"""
Honor pledge texts that the user chose to remember for reports (see report.py), in <user_dir>/pledges.json:

    {"assignments": {"<assignment id>": {"text": "<the pledge>", "saved_at": "<ISO time>",
                                         "course": {"id": 77, "code": "2IHA10", "year": "2025"}}}}

A pledge belongs to an Ans assignment, so it is remembered per assignment, together with the assignment's
course. The report pop-up of an assignment is filled with (in this order):
    1. the pledge remembered for that assignment;
    2. else the most recently saved pledge of another assignment of the same course (same code and year);
    3. else the most recently saved pledge of the same course in another year (iteration);
    4. else the most recently saved pledge of any assignment.
"saved_at" is updated every time a report is made with "Remember" ticked, so "most recently" means most
recently used for a report.
"""
import json
import logging
import os
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock

logger = logging.getLogger(__name__)

PLEDGES_FILE = "pledges.json"
MAX_LENGTH = 20000   # characters; a pledge is a few sentences

_path: Path | None = None
_lock = Lock()


def init(user_dir: Path):
    global _path
    _path = Path(user_dir) / PLEDGES_FILE


def _read() -> dict:
    if _path is None or not _path.exists():
        return {}
    try:
        with open(_path, "r", encoding="utf-8") as file:
            data = json.load(file)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError) as e:
        logger.warning(f"Could not read the remembered pledges ({_path.name}): {e.__class__.__name__}")
        return {}


def _write(data: dict):
    if _path is None:
        return
    try:
        os.makedirs(_path.parent, exist_ok=True)
        if not data.get("assignments"):
            if _path.exists():
                _path.unlink()
            return
        tmp = _path.with_name(_path.name + ".tmp")
        with open(tmp, "w", encoding="utf-8") as file:
            json.dump(data, file, indent=2, ensure_ascii=False)
        os.replace(tmp, _path)
    except OSError as e:
        logger.warning(f"Could not save the remembered pledges ({_path.name}): {e.__class__.__name__}")


def _entries(data: dict) -> dict[str, dict]:
    """The remembered pledges per assignment id. Entries of the first version (only the text) have no course."""
    assignments = data.get("assignments")
    if not isinstance(assignments, dict):
        return {}
    out = {}
    for key, value in assignments.items():
        if isinstance(value, str):
            value = {"text": value}
        if isinstance(value, dict) and isinstance(value.get("text"), str) and value["text"].strip():
            out[str(key)] = value
    return out


def _norm(value) -> str | None:
    value = str(value).strip().lower() if value is not None else ""
    return value or None


def _relation(course: dict | None, other: dict | None) -> str | None:
    """
    "same_course" (same course and year), "other_iteration" (same course, another year) or None (another or
    unknown course). Courses are compared by code (as the landing page groups them), else by Ans course id.
    """
    if not course or not other:
        return None
    code, other_code = _norm(course.get("code")), _norm(other.get("code"))
    if code and other_code:
        if code != other_code:
            return None
        year, other_year = _norm(course.get("year")), _norm(other.get("year"))
        return "same_course" if year == other_year else "other_iteration"
    if course.get("id") is not None and course.get("id") == other.get("id"):
        return "same_course"   # the same Ans course is the same iteration
    return None


def get(assignment_id: int, course: dict | None) -> dict:
    """
    The pledge to fill in for an assignment of `course` ({"id", "code", "year"}):
    {"pledge": text or None, "source": "assignment" | "same_course" | "other_iteration" | "other_course" | None}.
    """
    with _lock:
        entries = _entries(_read())
    own = entries.get(str(assignment_id))
    if own:
        return {"pledge": own["text"], "source": "assignment"}

    best: dict[str, tuple[str, str]] = {}   # source -> (saved_at, text)
    for entry in entries.values():
        source = _relation(course, entry.get("course")) or "other_course"
        saved_at = str(entry.get("saved_at") or "")
        if source not in best or saved_at > best[source][0]:
            best[source] = (saved_at, entry["text"])
    for source in ("same_course", "other_iteration", "other_course"):
        if source in best:
            return {"pledge": best[source][1], "source": source}
    return {"pledge": None, "source": None}


def remember(assignment_id: int, pledge: str, course: dict | None):
    """Remember `pledge` for this assignment (of `course`), as the most recently used one."""
    pledge = pledge.strip()
    if not pledge:
        forget_assignment(assignment_id)
        return
    with _lock:
        entries = _entries(_read())
        entries[str(assignment_id)] = {
            "text": pledge,
            "saved_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "course": {k: (course or {}).get(k) for k in ("id", "code", "year")},
        }
        _write({"assignments": entries})


def forget_assignment(assignment_id: int):
    """Stop remembering the pledge of this assignment ("Remember" was unticked, or the assignment was deleted)."""
    with _lock:
        entries = _entries(_read())
        if entries.pop(str(assignment_id), None) is None:
            return
        _write({"assignments": entries})
