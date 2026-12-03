"""
Read-only access to the retrieved responses and computed edit distances.

Unlike `responses.py`, this module keeps no "current answer" or HTML mode: every function takes
everything it needs as arguments. The only state is a cache of what was read from disk, which
`clear_cache()` drops (called by /api/reload). Flags are kept by flags.py; this module only adds
them to what it returns (`n_flags`, `flagged`, `other_flagged`).

Directory layout (see ans_response_fetcher.py):
    <response_dir>/<assignment>/<exercise>/<question>/<response>.pickle   snapshot history
    <response_dir>/<assignment>/meta.json                                 added time + course
    <response_dir>/<assignment>[/<exercise>[/<question>]]/name.txt        "<name> (<year> <code>) [<id>]"
    <results_dir>/<assignment>/<exercise>/<question>/<response>.pickle    factorization + edit distances
    <results_dir>/<assignment>/answers-summary.json                       summary per answer (see _load_answers)

Naming: an Ans assignment contains exercises ("questions" in the UI), which contain
questions ("subquestions" in the UI).
"""
import html
import json
import logging
import os
import pickle
import re
import shutil
import stat
import sys
from datetime import datetime, timezone
from pathlib import Path
import threading
from threading import Lock

from bs4 import BeautifulSoup

from src.dataviewer import flags

logger = logging.getLogger(__name__)

META_FILE = "meta.json"
SUMMARY_FILE = "answers-summary.json"
# Bump when the fields of a summary entry change, so old summary files are rebuilt
SUMMARY_VERSION = 2   # 2: answers starting with the predefined answer have one snapshot less
NAME_FILE = "name.txt"

HTML_MODES = ("Strip", "Keep", "Show")

_response_dir: Path | None = None
_results_dir: Path | None = None

_lock = Lock()
# assignment id -> list of answer summaries (see _load_answers)
_answers_cache: dict[int, list[dict]] = {}


def init(response_dir: Path, results_dir: Path):
    global _response_dir, _results_dir
    _response_dir = Path(response_dir)
    _results_dir = Path(results_dir)
    clear_cache()


def clear_cache():
    with _lock:
        _answers_cache.clear()


# ----------------------------------------------------------------------------------------------
# Names and metadata
# ----------------------------------------------------------------------------------------------

# name.txt is written as  name + suffix + " [" + id + "]",  where suffix is " (<year> <code>)",
# " (<year>)" or the literal "[YEAR]" when the course could not be fetched.
_ID_SUFFIX = re.compile(r"\s*\[\d+\]\s*$")
_COURSE_SUFFIX = re.compile(r"\s*\((?P<year>[^\s()]+)(?: (?P<code>[^()]*))?\)\s*$")
_UNKNOWN_YEAR_SUFFIX = re.compile(r"\s*\[YEAR\]\s*$")


def parse_name_file(text: str) -> tuple[str, str | None, str | None]:
    """
    Split the contents of a name.txt into (clean name, year, course code).
    """
    text = _ID_SUFFIX.sub("", text.strip())

    match = _COURSE_SUFFIX.search(text)
    if match:
        return text[:match.start()].strip(), match.group("year"), match.group("code")

    return _UNKNOWN_YEAR_SUFFIX.sub("", text).strip(), None, None


def _read_name(directory: Path, fallback: str) -> tuple[str, str | None, str | None]:
    path = directory / NAME_FILE
    if path.exists():
        try:
            name, year, code = parse_name_file(path.read_text(encoding="utf-8", errors="replace"))
            if name:
                return name, year, code
        except OSError as e:
            logger.warning(f"Could not read {path}: {e}")
    return fallback, None, None


def _number_to_letters(number: int) -> str:
    """1 -> "a", 2 -> "b", ..., 26 -> "z", 27 -> "aa" (like spreadsheet columns, but lower case)."""
    letters = ""
    while number > 0:
        number, rest = divmod(number - 1, 26)
        letters = chr(ord("a") + rest) + letters
    return letters


def _read_question_name(question_dir: Path, question_id: int) -> str:
    """
    Display name of a subquestion (an Ans question). Ans names them by their position, which is
    almost always a number counting from 1; those are shown as letters: 1 -> "a", 2 -> "b", ...
    Other names (already letters, or something like "2a") are kept as they are.
    """
    name, _, _ = _read_name(question_dir, "")
    if not name:
        return str(question_id)  # no name.txt: show the Ans id, never turn that into letters
    if name.isdigit() and int(name) > 0:
        return _number_to_letters(int(name))
    return name


def _question_sort_key(name: str):
    # "a" .. "z", then "aa": shorter names first, so the letters keep the order of the numbers
    return (len(name), _sort_key_name(name)) if name.isalpha() else (0, _sort_key_name(name))


def _folder_created_at(directory: Path) -> datetime:
    """
    Best guess of when a folder was created, for assignments retrieved before meta.json existed.
    On Windows st_ctime is the creation time; elsewhere it is the last metadata change.
    """
    st = directory.stat()
    ts = getattr(st, "st_birthtime", None) or st.st_ctime
    return datetime.fromtimestamp(ts, tz=timezone.utc)


def read_meta(assignment_dir: Path) -> dict:
    path = assignment_dir / META_FILE
    if path.exists():
        try:
            with open(path, "r", encoding="utf-8") as file:
                data = json.load(file)
            if isinstance(data, dict):
                return data
        except (OSError, ValueError) as e:
            logger.warning(f"Could not read {path}: {e}")
    return {}


def write_meta(assignment_dir: Path, **fields) -> dict:
    """
    Merge `fields` into the assignment's meta.json (keys with value None are ignored).
    `added_at` is only written if it is not there yet, so re-fetching keeps the original time.
    """
    os.makedirs(assignment_dir, exist_ok=True)
    meta = read_meta(assignment_dir)

    for key, value in fields.items():
        if value is None:
            continue
        if key == "added_at" and meta.get("added_at"):
            continue
        meta[key] = value

    tmp = assignment_dir / (META_FILE + ".tmp")
    with open(tmp, "w", encoding="utf-8") as file:
        json.dump(meta, file, indent=2, ensure_ascii=False)
    os.replace(tmp, assignment_dir / META_FILE)
    return meta


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _assignment_info(assignment_dir: Path, assignment_id: int) -> dict:
    meta = read_meta(assignment_dir)
    name, year, code = _read_name(assignment_dir, str(assignment_id))

    added_at = meta.get("added_at")
    added_at_estimated = False
    if not added_at:
        added_at = _folder_created_at(assignment_dir).isoformat(timespec="seconds")
        added_at_estimated = True

    course = {
        "id": meta.get("course_id"),
        "name": meta.get("course_name"),
        "code": meta.get("course_code") or code,
        "year": meta.get("course_year") or year,
    }

    return {
        "id": assignment_id,
        "name": meta.get("assignment_name") or name,
        "added_at": added_at,
        "added_at_estimated": added_at_estimated,
        "course": course,
        "retrieval_state": meta.get("retrieval_state"),
    }


def _course_key(course: dict) -> str:
    # Code + year first, so assignments retrieved before meta.json existed (which only know the
    # code and year from name.txt) end up in the same group as newer ones of the same course.
    if course.get("code"):
        return f"code:{course['code']}|{course.get('year')}"
    if course.get("id") is not None:
        return f"id:{course['id']}"
    if course.get("year"):
        return f"year:{course['year']}"
    return "unknown"


def _int_dirs(directory: Path) -> list[tuple[int, Path]]:
    out = []
    if not directory.is_dir():
        return out
    for child in directory.iterdir():
        if child.is_dir() and child.name.isdigit():
            out.append((int(child.name), child))
    out.sort()
    return out


def _response_files(question_dir: Path) -> list[tuple[int, Path]]:
    out = []
    for child in question_dir.glob("*.pickle"):
        if child.stem.isdigit():
            out.append((int(child.stem), child))
    out.sort()
    return out


def _sort_key_name(name: str):
    # natural sort, so "Question 10" comes after "Question 9"
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", name)]


# ----------------------------------------------------------------------------------------------
# Snapshots
# ----------------------------------------------------------------------------------------------

def _load_pickle(path: Path, default=None):
    if not path.exists():
        return default
    with open(path, "rb") as file:
        return pickle.load(file)


def _has_content(version) -> bool:
    return (isinstance(version, dict)
            and isinstance(version.get("changes"), dict)
            and version["changes"].get("content") is not None)


def _strip(content: str) -> str:
    # Same stripping as used when computing the edit distances (editdistance/algorithms/util.py)
    return BeautifulSoup(content, "lxml").get_text()


def _render(content: str, html_mode: str) -> str:
    if html_mode == "Strip":
        return _strip(content)
    if html_mode == "Show":
        return html.escape(content)
    return content


def _align_results(history: list, result: dict | None) -> list[tuple[list | None, int | None]]:
    """
    For every entry in `history`, return its (factorization, edit distance) from the results pickle,
    or (None, None) if there is none.

    The results only contain entries for snapshots that had text: the batch computation (the normal
    path) skips snapshots that are empty after stripping HTML, the older single-file computation only
    skips snapshots without content. We pick whichever rule matches the number of results.
    """
    aligned: list[tuple[list | None, int | None]] = [(None, None)] * len(history)
    if not result:
        return aligned

    factorizations = result.get("factorization") or []
    edit_distances = result.get("edit_distances") or []
    if len(factorizations) == 0:
        return aligned

    non_empty = [i for i, v in enumerate(history) if _has_content(v) and _strip(v["changes"]["content"]) != ""]
    not_none = [i for i, v in enumerate(history) if _has_content(v)]

    if len(factorizations) == len(non_empty):
        indices = non_empty
    elif len(factorizations) == len(not_none):
        indices = not_none
    else:
        logger.warning(f"Results do not line up with the snapshots ({len(factorizations)} results, "
                       f"{len(non_empty)} non-empty snapshots). Aligning from the start.")
        indices = non_empty

    eds_line_up = len(edit_distances) == len(factorizations)
    for k, (i, factorization) in enumerate(zip(indices, factorizations)):
        ed = edit_distances[k] if eds_line_up else len(factorization)
        aligned[i] = (list(factorization), int(ed))

    return aligned


def _split_history(history: list) -> tuple[int | None, list[int]]:
    """
    Return (index of the predefined-answer entry or None, indices of the numbered snapshots).
    Entries without any content are not snapshots of the answer and are left out.
    """
    template_index = None
    numbered = []
    for i, version in enumerate(history):
        if not _has_content(version):
            continue
        if version.get("is_artificial", False):
            if template_index is None:
                template_index = i
            continue
        numbered.append(i)
    return template_index, numbered


def _starts_with_template(history: list, template_index: int | None, numbered: list[int]) -> bool:
    """
    Whether the student's first snapshot is just the predefined answer. Ans saves the predefined answer
    as the first snapshot, so it would be shown twice (as snapshot 0 and 1); then that first snapshot
    takes the place of snapshot 0 (it has a timestamp, the artificial entry has not).
    """
    if template_index is None or not numbered:
        return False
    template = history[template_index]["changes"]["content"]
    first = history[numbered[0]]["changes"]["content"]
    return first == template or _strip(first) == _strip(template)


def _first_value(history: list, key: str):
    for version in history:
        if isinstance(version, dict) and version.get(key) is not None:
            return version[key]
    return None


# ----------------------------------------------------------------------------------------------
# Answer summaries (one per student per question)
# ----------------------------------------------------------------------------------------------

def _file_stamp(path: Path) -> list[int] | None:
    """(modification time, size) of a file, or None if it does not exist. Reading this does not open the file."""
    try:
        st = path.stat()
    except FileNotFoundError:
        return None
    return [st.st_mtime_ns, st.st_size]


def _summary_path(assignment_id: int) -> Path:
    return _results_dir / str(assignment_id) / SUMMARY_FILE


def _read_summary(assignment_id: int) -> dict[str, dict]:
    path = _summary_path(assignment_id)
    try:
        with open(path, "r", encoding="utf-8") as file:
            data = json.load(file)
        if isinstance(data, dict) and data.get("version") == SUMMARY_VERSION and isinstance(data.get("answers"), dict):
            return data["answers"]
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as e:
        logger.warning(f"Could not read {path}, rebuilding it: {e}")
    return {}


def _write_summary(assignment_id: int, entries: dict[str, dict]):
    path = _summary_path(assignment_id)
    try:
        os.makedirs(path.parent, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}-{threading.get_ident()}.tmp")
        with open(tmp, "w", encoding="utf-8") as file:
            json.dump({"version": SUMMARY_VERSION, "answers": entries}, file, separators=(",", ":"))
        os.replace(tmp, path)
    except OSError as e:
        # Only makes the next start slower: the answers are read from the pickles again
        logger.warning(f"Could not write {path}: {e}")


def _summarize(assignment_id: int, exercise_id: int, question_id: int, path: Path, result_path: Path) -> dict | None:
    """Read one answer's pickles and return the fields of its summary, or None if it cannot be read."""
    try:
        history = _load_pickle(path, [])
    except Exception as e:
        logger.warning(f"Could not read response {path.relative_to(_response_dir)}: {e}")
        return None

    try:
        result = _load_pickle(result_path)
    except Exception as e:
        logger.warning(f"Could not read result {result_path.relative_to(_results_dir)}: {e}")
        result = None

    template_index, numbered = _split_history(history)
    largest_edit = int(result["max"]) if result else 0
    if _starts_with_template(history, template_index, numbered):
        # snapshot 0 is the first real snapshot (see get_answer): its edit distance does not count
        aligned = _align_results(history, result)
        numbered = numbered[1:]
        if result:
            largest_edit = max((aligned[i][1] or 0 for i in numbered), default=0)
    return {
        "user_id": _first_value(history, "user_id"),
        "result_id": _first_value(history, "result_id"),
        "largest_edit": largest_edit,
        "n_snapshots": len(numbered),
        "computed": result is not None,
    }


def _load_answers(assignment_id: int) -> list[dict]:
    """
    A short summary of every answer of one assignment (one per student per question).

    Reading every snapshot history and results pickle is slow (they hold every snapshot's text and
    factorization), while the summary only needs a few numbers from them. So the summaries are kept
    in <results_dir>/<assignment>/answers-summary.json, together with the modification time and size
    of both pickles they came from. An answer's pickles are only read again when one of them changed
    (or appeared, or disappeared), so after a fetch or recompute the file corrects itself.
    The result is also cached in memory until clear_cache().
    """
    with _lock:
        if assignment_id in _answers_cache:
            return _answers_cache[assignment_id]

    assignment_dir = _response_dir / str(assignment_id)
    stored = _read_summary(assignment_id)
    entries: dict[str, dict] = {}
    answers = []
    n_read = 0

    for exercise_id, exercise_dir in _int_dirs(assignment_dir):
        exercise_name, _, _ = _read_name(exercise_dir, str(exercise_id))

        for question_id, question_dir in _int_dirs(exercise_dir):
            question_name = _read_question_name(question_dir, question_id)

            for response_id, path in _response_files(question_dir):
                result_path = _results_dir / str(assignment_id) / str(exercise_id) / str(question_id) / path.name
                key = f"{exercise_id}/{question_id}/{response_id}"
                stamps = {"response_file": _file_stamp(path), "result_file": _file_stamp(result_path)}

                entry = stored.get(key)
                if entry is None or any(entry.get(k) != v for k, v in stamps.items()):
                    fields = _summarize(assignment_id, exercise_id, question_id, path, result_path)
                    n_read += 1
                    if fields is None:
                        continue
                    entry = {**fields, **stamps}
                entries[key] = entry

                answers.append({
                    "assignment_id": assignment_id,
                    "exercise_id": exercise_id,
                    "question_id": question_id,
                    "response_id": response_id,
                    "exercise_name": exercise_name,
                    "question_name": question_name,
                    "user_id": entry["user_id"],
                    "result_id": entry["result_id"],
                    "largest_edit": entry["largest_edit"],
                    "n_snapshots": entry["n_snapshots"],
                    "computed": entry["computed"],
                })

    # Rewrite the file if anything changed (also when answers disappeared), but not for an empty or deleted assignment
    if (n_read or entries.keys() != stored.keys()) and assignment_dir.is_dir():
        _write_summary(assignment_id, entries)
    if n_read:
        logger.info(f"Assignment {assignment_id}: read {n_read} of {len(entries)} answers from their pickles, "
                    f"the rest from {SUMMARY_FILE}")

    with _lock:
        _answers_cache[assignment_id] = answers
    return answers


def warm_up(assignment_id: int):
    """Build the summary of an assignment now (e.g. right after it was fetched), so opening it later is quick."""
    try:
        _load_answers(assignment_id)
    except Exception as e:
        logger.warning(f"Could not prepare the answer summary of assignment {assignment_id}: {e}")


# ----------------------------------------------------------------------------------------------
# Public queries
# ----------------------------------------------------------------------------------------------

def get_assignment_tree() -> dict:
    """
    All loaded assignments, grouped by course.
    Courses are ordered by when their first assignment was added (newest first),
    assignments within a course by when they were added (newest first). The landing page re-sorts
    them as set in the settings (by name, first_added_at or last_added_at of a course).
    """
    courses: dict[str, dict] = {}

    for assignment_id, assignment_dir in _int_dirs(_response_dir):
        info = _assignment_info(assignment_dir, assignment_id)

        exercises = []
        for exercise_id, exercise_dir in _int_dirs(assignment_dir):
            exercise_name, _, _ = _read_name(exercise_dir, str(exercise_id))
            questions = []
            for question_id, question_dir in _int_dirs(exercise_dir):
                question_name = _read_question_name(question_dir, question_id)
                n_answers = len(_response_files(question_dir))
                if n_answers == 0:
                    continue
                questions.append({"id": question_id, "name": question_name, "n_answers": n_answers})

            if not questions:
                continue
            questions.sort(key=lambda q: _question_sort_key(q["name"]))
            exercises.append({
                "id": exercise_id,
                "name": exercise_name,
                "n_answers": sum(q["n_answers"] for q in questions),
                "questions": questions,
            })

        incomplete = incomplete_stage(info["retrieval_state"])
        # An assignment whose fetch was interrupted before any answer was saved is still shown, so it
        # can be fetched again or deleted.
        if not exercises and incomplete != "fetch":
            continue

        flag_counts = flags.count_flags(assignment_id)
        for exercise in exercises:
            exercise["n_flags"] = flag_counts["exercises"].get(exercise["id"], 0)
            for question in exercise["questions"]:
                question["n_flags"] = flag_counts["questions"].get((exercise["id"], question["id"]), 0)

        assignment = {
            "id": assignment_id,
            "name": info["name"],
            "added_at": info["added_at"],
            "added_at_estimated": info["added_at_estimated"],
            # the last retrieval was interrupted or failed, so answers or edit distances may be missing
            "incomplete": incomplete is not None,
            # "fetch": stopped while fetching from Ans; "compute": stopped while computing edit distances
            "incomplete_stage": incomplete,
            "n_answers": sum(e["n_answers"] for e in exercises),
            "n_flags": flag_counts["total"],
            "n_flagged_students": flag_counts["students"],
            "exercises": exercises,  # in Ans id order (roughly the order they were created)
        }

        key = _course_key(info["course"])
        if key not in courses:
            courses[key] = {**info["course"], "key": key, "first_added_at": info["added_at"],
                            "last_added_at": info["added_at"], "assignments": []}
        course = courses[key]
        course["assignments"].append(assignment)
        if info["added_at"] < course["first_added_at"]:
            course["first_added_at"] = info["added_at"]
        if info["added_at"] > course["last_added_at"]:
            course["last_added_at"] = info["added_at"]
        # a later-fetched assignment may know the full course name
        for field in ("name", "code", "year"):
            if not course.get(field) and info["course"].get(field):
                course[field] = info["course"][field]

    out = list(courses.values())
    for course in out:
        course["assignments"].sort(key=lambda a: a["added_at"], reverse=True)
    out.sort(key=lambda c: c["first_added_at"], reverse=True)

    return {"courses": out}


def incomplete_stage(retrieval_state: str | None) -> str | None:
    """
    Where the last retrieval of an assignment stopped, from meta.json's "retrieval_state":
        "fetching" (or "running", written by older versions), "failed"   -> "fetch"
        "computing" (all answers fetched, edit distances not all done)  -> "compute"
        "done", or no state (fetched before meta.json existed)          -> None
    """
    if retrieval_state in ("fetching", "running", "failed"):
        return "fetch"
    if retrieval_state == "computing":
        return "compute"
    return None


def get_incomplete_stage(assignment_id: int) -> str | None:
    assignment_dir = _response_dir / str(assignment_id)
    if not assignment_dir.is_dir():
        return None
    return incomplete_stage(read_meta(assignment_dir).get("retrieval_state"))


def response_batches(assignment_id: int) -> list[list[dict]]:
    """
    The answers of an assignment on disk, grouped per student (Ans result) like the fetcher queues them
    for the edit distance computation: a list of batches of {"base_path", "rel_file_path"}.
    """
    groups: dict = {}
    assignment_dir = _response_dir / str(assignment_id)
    for exercise_id, exercise_dir in _int_dirs(assignment_dir):
        for question_id, question_dir in _int_dirs(exercise_dir):
            for response_id, path in _response_files(question_dir):
                try:
                    result_id = _first_value(_load_pickle(path, []), "result_id")
                except Exception as e:
                    logger.warning(f"Could not read response {path.relative_to(_response_dir)}: {e}")
                    continue
                # without a result id, the answer is computed on its own
                key = ("result", result_id) if result_id is not None else ("response", response_id)
                groups.setdefault(key, []).append({
                    "base_path": _response_dir,
                    "rel_file_path": path.relative_to(_response_dir),
                })
    return list(groups.values())


def has_answers(assignment_id: int) -> bool:
    """
    Whether the assignment is loaded, i.e. at least one answer of it is on disk.
    """
    assignment_dir = _response_dir / str(assignment_id)
    for _, exercise_dir in _int_dirs(assignment_dir):
        for _, question_dir in _int_dirs(exercise_dir):
            if _response_files(question_dir):
                return True
    return False


def assignment_name(assignment_id: int) -> str | None:
    """
    The name of a loaded assignment, or None if it is not on disk.
    """
    assignment_dir = _response_dir / str(assignment_id)
    if not assignment_dir.is_dir():
        return None
    return _assignment_info(assignment_dir, assignment_id)["name"]


def get_scope_info(assignment_id: int, exercise_id: int | None = None, question_id: int | None = None,
                   user_id: int | None = None, result_id: int | None = None, flagged_only: bool = False) -> dict:
    """
    Names of a scope, for the header of the answer view. Raises KeyError if it does not exist.
    A scope can also be the answers of one student (`student`: the Ans user id, or else result id)
    or only the flagged answers (`flagged`).
    """
    assignment_dir = _response_dir / str(assignment_id)
    if not assignment_dir.is_dir():
        raise KeyError(f"Unknown assignment {assignment_id}")
    info = _assignment_info(assignment_dir, assignment_id)

    scope = {
        "assignment": {"id": assignment_id, "name": info["name"]},
        "exercise": None,
        "question": None,
        "student": ({"user_id": user_id, "result_id": result_id if user_id is None else None}
                    if user_id is not None or result_id is not None else None),
        "flagged": flagged_only,
        "course": info["course"],
    }

    if exercise_id is not None:
        exercise_dir = assignment_dir / str(exercise_id)
        if not exercise_dir.is_dir():
            raise KeyError(f"Unknown exercise {exercise_id} in assignment {assignment_id}")
        scope["exercise"] = {"id": exercise_id, "name": _read_name(exercise_dir, str(exercise_id))[0]}

        if question_id is not None:
            question_dir = exercise_dir / str(question_id)
            if not question_dir.is_dir():
                raise KeyError(f"Unknown question {question_id} in exercise {exercise_id}")
            scope["question"] = {"id": question_id, "name": _read_question_name(question_dir, question_id)}

    return scope


def get_answers(assignment_id: int, exercise_id: int | None = None, question_id: int | None = None,
                user_id: int | None = None, result_id: int | None = None, flagged_only: bool = False) -> list[dict]:
    """
    One entry per student per question in the scope, sorted by largest edit (descending).
    `flagged` says whether that answer is flagged. With user_id (or else result_id) only that student's
    answers, with flagged_only only the flagged answers.
    """
    flagged = {(f.get("exercise_id"), f.get("question_id"), f.get("response_id"))
               for f in flags.get_flags(assignment_id)}
    answers = [{**a, "flagged": (a["exercise_id"], a["question_id"], a["response_id"]) in flagged}
               for a in _load_answers(assignment_id)
               if (exercise_id is None or a["exercise_id"] == exercise_id)
               and (question_id is None or a["question_id"] == question_id)]
    if user_id is not None:
        answers = [a for a in answers if a["user_id"] == user_id]
    elif result_id is not None:
        answers = [a for a in answers if a["user_id"] is None and a["result_id"] == result_id]
    if flagged_only:
        answers = [a for a in answers if a["flagged"]]

    answers.sort(key=lambda a: (-a["largest_edit"],
                                a["user_id"] if a["user_id"] is not None else float("inf"),
                                a["exercise_id"], a["question_id"], a["response_id"]))
    return answers


def find_answer(assignment_id: int, exercise_id: int, question_id: int, response_id: int) -> dict:
    """
    The summary of one answer (see _load_answers). Raises KeyError if it does not exist.
    """
    for answer in _load_answers(assignment_id):
        if (answer["exercise_id"], answer["question_id"], answer["response_id"]) == \
                (exercise_id, question_id, response_id):
            return dict(answer)
    raise KeyError(f"Unknown answer {assignment_id}/{exercise_id}/{question_id}/{response_id}")


def get_answer(assignment_id: int, exercise_id: int, question_id: int, response_id: int,
               html_mode: str = "Strip") -> dict:
    """
    The full history of one answer. Raises KeyError if it does not exist.

    Snapshot 0 is the predefined answer if the question has one, otherwise an empty text.
    Snapshots 1..n are the real snapshots, oldest first.
    If the first real snapshot is just the predefined answer (Ans saves that one first), it becomes
    snapshot 0 instead of the artificial entry, with its timestamp, so it is not shown twice.
    `factorization` lists the phrase lengths of the HTML-stripped text (0 = a newly typed character,
    >0 = a phrase copied from earlier text), so it only matches `text` when html_mode is "Strip".
    """
    if html_mode not in HTML_MODES:
        raise ValueError(f"Unknown HTML mode {html_mode!r}, expected one of {', '.join(HTML_MODES)}")

    ids = [assignment_id, exercise_id, question_id]
    rel = Path(*[str(i) for i in ids]) / f"{response_id}.pickle"
    response_path = _response_dir / rel
    if not response_path.exists():
        raise KeyError(f"Unknown answer {'/'.join(str(i) for i in ids + [response_id])}")

    history = _load_pickle(response_path, [])
    result = _load_pickle(_results_dir / rel)
    aligned = _align_results(history, result)
    template_index, numbered = _split_history(history)

    if _starts_with_template(history, template_index, numbered):
        first = numbered[0]
        numbered = numbered[1:]
        factorization, _ = aligned[first]
        snapshot0 = {
            "number": 0,
            "is_template": True,
            "timestamp": history[first].get("timestamp"),
            "text": _render(history[first]["changes"]["content"], html_mode),
            "edit_distance": 0,
            "factorization": factorization,
        }
    elif template_index is not None:
        factorization, _ = aligned[template_index]
        snapshot0 = {
            "number": 0,
            "is_template": True,
            "timestamp": None,
            "text": _render(history[template_index]["changes"]["content"], html_mode),
            "edit_distance": 0,
            "factorization": factorization,
        }
    else:
        snapshot0 = {
            "number": 0,
            "is_template": False,
            "timestamp": None,
            "text": "",
            "edit_distance": 0,
            "factorization": [],
        }

    snapshots = [snapshot0]
    for number, i in enumerate(numbered, start=1):
        version = history[i]
        factorization, ed = aligned[i]
        if ed is None and result is not None:
            ed = 0  # empty after stripping HTML: nothing new was typed
            factorization = []
        snapshots.append({
            "number": number,
            "is_template": False,
            "timestamp": version.get("timestamp"),
            "text": _render(version["changes"]["content"], html_mode),
            "edit_distance": ed,
            "factorization": factorization,
        })

    real_eds = [s["edit_distance"] for s in snapshots[1:] if s["edit_distance"] is not None]
    largest = max(real_eds, default=0)
    largest_number = next((s["number"] for s in snapshots[1:] if s["edit_distance"] == largest), None) \
        if real_eds else None

    scope = get_scope_info(assignment_id, exercise_id, question_id)
    user_id = _first_value(history, "user_id")
    result_id = _first_value(history, "result_id")

    return {
        "assignment_id": assignment_id,
        "exercise_id": exercise_id,
        "question_id": question_id,
        "response_id": response_id,
        "assignment_name": scope["assignment"]["name"],
        "exercise_name": scope["exercise"]["name"],
        "question_name": scope["question"]["name"],
        "course": scope["course"],
        "user_id": user_id,
        "result_id": result_id,
        "flagged": flags.is_flagged(assignment_id, exercise_id, question_id, response_id),
        "other_flagged": flags.other_flagged(assignment_id, exercise_id, question_id, response_id,
                                             user_id, result_id),
        "html_mode": html_mode,
        "computed": result is not None,
        "largest_edit": largest,
        "largest_edit_snapshot": largest_number,
        "n_snapshots": len(snapshots) - 1,
        "snapshots": snapshots,
    }


# ----------------------------------------------------------------------------------------------
# Deleting
# ----------------------------------------------------------------------------------------------

def _make_writable_and_retry(func, path, _exc):
    # Windows refuses to delete read-only files; clear the flag and try once more.
    os.chmod(path, stat.S_IWRITE)
    func(path)


def _rmtree(path: Path):
    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=_make_writable_and_retry)
    else:
        shutil.rmtree(path, onerror=_make_writable_and_retry)


def delete_assignment(assignment_id: int) -> dict:
    """
    Remove an assignment's retrieved responses, computed edit distances and flags from disk.
    Raises KeyError if the assignment is not loaded.
    """
    response_path = _response_dir / str(assignment_id)
    if not response_path.is_dir():
        raise KeyError(f"Unknown assignment {assignment_id}")

    removed = []
    for root in (_response_dir, _results_dir):
        path = (root / str(assignment_id)).resolve()
        # never remove anything outside the data folders
        if path.parent != root.resolve() or not path.is_dir():
            continue
        _rmtree(path)
        removed.append(root.name)

    with _lock:
        _answers_cache.pop(assignment_id, None)

    if flags.delete_assignment(assignment_id):
        removed.append("flags")

    logger.info(f"Deleted assignment {assignment_id} ({', '.join(removed)})")
    return {"id": assignment_id, "deleted": True}
