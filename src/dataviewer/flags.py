"""
Flags: student answers a teacher marked as possible fraud.

A flag belongs to one student answer, i.e. one student's answer to one question ("subquestion" in
the UI), identified by (assignment, exercise, question, response). Flags are only stored on this
computer, one JSON file per assignment:

    <user_dir>/flags/<assignment>.json
        {"assignment_id": 100,
         "flags": [{"exercise_id": 10, "question_id": 1, "response_id": 9001,
                    "user_id": 7, "result_id": 555, "flagged_at": "2026-11-26T14:30:00+00:00"}, ...]}

user_id and result_id are copied from the answer when it is flagged, so "another answer by this
student was flagged" can be worked out without opening every answer again.
"""
import json
import logging
import os
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock

logger = logging.getLogger(__name__)

FLAGS_DIR = "flags"

_flags_dir: Path | None = None
_lock = Lock()


def init(user_dir: Path):
    global _flags_dir
    _flags_dir = Path(user_dir) / FLAGS_DIR
    os.makedirs(_flags_dir, exist_ok=True)


def _path(assignment_id: int) -> Path:
    return _flags_dir / f"{int(assignment_id)}.json"


def _read(assignment_id: int) -> list[dict]:
    path = _path(assignment_id)
    if not path.exists():
        return []
    try:
        with open(path, "r", encoding="utf-8") as file:
            data = json.load(file)
        flags = data.get("flags") if isinstance(data, dict) else None
        if isinstance(flags, list):
            return [f for f in flags if isinstance(f, dict)]
        raise ValueError("no 'flags' list")
    except (OSError, ValueError) as e:
        logger.error(f"Could not read the flags of assignment {assignment_id} ({path}): {e}")
        raise RuntimeError(f"The flags file of assignment {assignment_id} could not be read: {e}")


def _write(assignment_id: int, flags: list[dict]):
    path = _path(assignment_id)
    if not flags:
        if path.exists():
            path.unlink()
        return
    tmp = path.with_suffix(".json.tmp")
    with open(tmp, "w", encoding="utf-8") as file:
        json.dump({"assignment_id": int(assignment_id), "flags": flags}, file, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


def _same_answer(flag: dict, exercise_id: int, question_id: int, response_id: int) -> bool:
    return (flag.get("exercise_id") == exercise_id
            and flag.get("question_id") == question_id
            and flag.get("response_id") == response_id)


def student_key(user_id, result_id) -> str | None:
    """
    What identifies a student within one assignment: the Ans user id, or else the Ans result id
    (one result per student per assignment). None if neither is known.
    """
    if user_id is not None:
        return f"user:{user_id}"
    if result_id is not None:
        return f"result:{result_id}"
    return None


# ----------------------------------------------------------------------------------------------
# Queries
# ----------------------------------------------------------------------------------------------

def get_flags(assignment_id: int) -> list[dict]:
    """
    All flags of one assignment (oldest first). Unreadable flag files count as no flags here,
    so the answers stay viewable; changing flags of such an assignment gives an error instead.
    """
    with _lock:
        try:
            return _read(assignment_id)
        except RuntimeError:
            return []


def is_flagged(assignment_id: int, exercise_id: int, question_id: int, response_id: int) -> bool:
    return any(_same_answer(f, exercise_id, question_id, response_id) for f in get_flags(assignment_id))


def other_flagged(assignment_id: int, exercise_id: int, question_id: int, response_id: int,
                  user_id, result_id) -> bool:
    """
    Whether another answer by the same student in the same assignment is flagged.
    """
    key = student_key(user_id, result_id)
    if key is None:
        return False
    return any(student_key(f.get("user_id"), f.get("result_id")) == key
               and not _same_answer(f, exercise_id, question_id, response_id)
               for f in get_flags(assignment_id))


def count_flags(assignment_id: int) -> dict:
    """
    Number of flags of one assignment: {"total": n, "exercises": {e: n}, "questions": {(e, q): n}}.
    """
    out = {"total": 0, "exercises": {}, "questions": {}}
    for flag in get_flags(assignment_id):
        e, q = flag.get("exercise_id"), flag.get("question_id")
        out["total"] += 1
        out["exercises"][e] = out["exercises"].get(e, 0) + 1
        out["questions"][(e, q)] = out["questions"].get((e, q), 0) + 1
    return out


# ----------------------------------------------------------------------------------------------
# Changes
# ----------------------------------------------------------------------------------------------

def set_flag(assignment_id: int, exercise_id: int, question_id: int, response_id: int, flagged: bool,
             user_id=None, result_id=None) -> list[dict]:
    """
    Flag (flagged=True) or unflag one student answer. Doing it twice changes nothing.
    Returns the assignment's flags afterwards.
    """
    with _lock:
        flags = _read(assignment_id)
        others = [f for f in flags if not _same_answer(f, exercise_id, question_id, response_id)]

        if flagged:
            if len(others) < len(flags):
                return flags  # already flagged: keep the original time
            flags = others + [{
                "exercise_id": exercise_id,
                "question_id": question_id,
                "response_id": response_id,
                "user_id": user_id,
                "result_id": result_id,
                "flagged_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            }]
        else:
            if len(others) == len(flags):
                return flags  # was not flagged
            flags = others

        _write(assignment_id, flags)

    logger.info(f"{'Flagged' if flagged else 'Unflagged'} answer "
                f"{assignment_id}/{exercise_id}/{question_id}/{response_id}")
    return flags


def delete_assignment(assignment_id: int) -> bool:
    """
    Remove all flags of an assignment. Returns whether there were any.
    """
    with _lock:
        path = _path(assignment_id)
        existed = path.exists()
        if existed:
            path.unlink()
        tmp = path.with_suffix(".json.tmp")
        if tmp.exists():
            tmp.unlink()
    return existed
