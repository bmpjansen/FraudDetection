"""
The user's settings (the settings pop-up on the landing page) and the reminders to delete old data.

Settings are stored in <user_dir>/settings.json, snoozed reminders in <user_dir>/reminders.json:

    settings.json   {"reminder_after": "3_months", "remember_api_key": false, "dark_mode": false,
                     "highlight_colors": "standard", "course_sort": "first_added_desc",
                     "assignment_sort": "name_asc"}
    reminders.json  {"snoozed_until": {"<assignment id>": "<ISO time>"}}

A course needs a reminder when its most recently added assignment was added longer than
"reminder_after" ago. The reminder lists the assignments of such courses, except those that are
snoozed: for the rest of this run of the program ("Snooze once", kept in memory only), or until a
time stored in reminders.json ("Snooze for 1 week / 1 month").
"""
import calendar
import json
import logging
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock

logger = logging.getLogger(__name__)

SETTINGS_FILE = "settings.json"
REMINDERS_FILE = "reminders.json"

# value -> (label, (months, minutes)) ; None = never
REMINDER_OPTIONS = {
    "5_minutes": ("5 minutes", (0, 5)),
    "1_month": ("1 month", (1, 0)),
    "3_months": ("3 months", (3, 0)),
    "6_months": ("6 months", (6, 0)),
    "9_months": ("9 months", (9, 0)),
    "1_year": ("1 year", (12, 0)),
    "never": ("never", None),
}
HIGHLIGHT_OPTIONS = ("standard", "red_green", "blue_yellow")
COURSE_SORT_OPTIONS = ("name_asc", "name_desc", "first_added_desc", "first_added_asc",
                       "last_added_desc", "last_added_asc")
ASSIGNMENT_SORT_OPTIONS = ("name_asc", "name_desc", "added_desc", "added_asc")
SNOOZE_OPTIONS = {"session": None, "1_week": (0, 7), "1_month": (1, 0)}   # (months, days)

DEFAULTS = {
    "reminder_after": "3_months",
    "remember_api_key": False,
    "dark_mode": False,
    "highlight_colors": "standard",
    "course_sort": "first_added_desc",
    "assignment_sort": "name_asc",
}

_VALID = {
    "reminder_after": lambda v: v in REMINDER_OPTIONS,
    "remember_api_key": lambda v: isinstance(v, bool),
    "dark_mode": lambda v: isinstance(v, bool),
    "highlight_colors": lambda v: v in HIGHLIGHT_OPTIONS,
    "course_sort": lambda v: v in COURSE_SORT_OPTIONS,
    "assignment_sort": lambda v: v in ASSIGNMENT_SORT_OPTIONS,
}

_user_dir: Path | None = None
_lock = Lock()
_snoozed_this_run: set[int] = set()   # "Snooze once": until the program is closed


def init(user_dir: Path):
    global _user_dir
    _user_dir = Path(user_dir)


# ----------------------------------------------------------------------------------------------
# Files
# ----------------------------------------------------------------------------------------------

def _read_json(name: str) -> dict:
    if _user_dir is None:
        return {}
    path = _user_dir / name
    if not path.exists():
        return {}
    try:
        with open(path, "r", encoding="utf-8") as file:
            data = json.load(file)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError) as e:
        logger.warning(f"Could not read {name}: {e.__class__.__name__}")
        return {}


def _write_json(name: str, data: dict):
    if _user_dir is None:
        return
    path = _user_dir / name
    try:
        os.makedirs(path.parent, exist_ok=True)
        tmp = path.with_name(path.name + ".tmp")
        with open(tmp, "w", encoding="utf-8") as file:
            json.dump(data, file, indent=2)
        os.replace(tmp, path)
    except OSError as e:
        logger.warning(f"Could not save {name}: {e.__class__.__name__}")


# ----------------------------------------------------------------------------------------------
# Settings
# ----------------------------------------------------------------------------------------------

def get() -> dict:
    """All settings; missing or invalid values get their default."""
    with _lock:
        stored = _read_json(SETTINGS_FILE)
    out = dict(DEFAULTS)
    for key, valid in _VALID.items():
        if key in stored and valid(stored[key]):
            out[key] = stored[key]
    return out


def update(changes: dict) -> dict:
    """
    Change some settings. Raises ValueError for an unknown setting or value.
    Returns all settings afterwards.
    """
    for key, value in changes.items():
        if key not in _VALID:
            raise ValueError(f"Unknown setting {key!r}")
        if not _VALID[key](value):
            raise ValueError(f"Invalid value for {key!r}: {value!r}")
    with _lock:
        stored = _read_json(SETTINGS_FILE)
        stored.update(changes)
        _write_json(SETTINGS_FILE, {k: v for k, v in stored.items() if k in _VALID})
    return get()


def remember_api_key() -> bool:
    return get()["remember_api_key"]


# ----------------------------------------------------------------------------------------------
# Reminders to delete old data
# ----------------------------------------------------------------------------------------------

def _add_months(moment: datetime, months: int) -> datetime:
    month = moment.month - 1 + months
    year = moment.year + month // 12
    month = month % 12 + 1
    day = min(moment.day, calendar.monthrange(year, month)[1])
    return moment.replace(year=year, month=month, day=day)


def _parse_time(text) -> datetime | None:
    try:
        moment = datetime.fromisoformat(str(text))
    except (TypeError, ValueError):
        return None
    if moment.tzinfo is None:   # written by older versions in local time
        moment = moment.astimezone()
    return moment


def _now() -> datetime:
    return datetime.now(timezone.utc)


def reminder_due_at(last_added_at: str) -> datetime | None:
    """When a course whose last assignment was added at `last_added_at` needs a reminder (None: never)."""
    _, interval = REMINDER_OPTIONS[get()["reminder_after"]]
    added = _parse_time(last_added_at)
    if interval is None or added is None:
        return None
    months, minutes = interval
    return _add_months(added, months) + timedelta(minutes=minutes)


def _snoozed() -> dict[int, datetime]:
    data = _read_json(REMINDERS_FILE).get("snoozed_until")
    out = {}
    if isinstance(data, dict):
        for key, value in data.items():
            moment = _parse_time(value)
            if str(key).isdigit() and moment is not None:
                out[int(key)] = moment
    return out


def is_snoozed(assignment_id: int, now: datetime | None = None) -> bool:
    if assignment_id in _snoozed_this_run:
        return True
    until = _snoozed().get(assignment_id)
    return until is not None and until > (now or _now())


def due_reminders(courses: list[dict]) -> dict:
    """
    The courses (from store.get_assignment_tree) that need a reminder, each with its assignments that
    are not snoozed. Courses without such assignments are left out.
    """
    current = get()
    label, _ = REMINDER_OPTIONS[current["reminder_after"]]
    now = _now()
    out = []
    for course in courses:
        due_at = reminder_due_at(course.get("last_added_at"))
        if due_at is None or due_at > now:
            continue
        assignments = [{"id": a["id"], "name": a["name"], "added_at": a["added_at"]}
                       for a in course["assignments"] if not is_snoozed(a["id"], now)]
        if assignments:
            out.append({**{k: v for k, v in course.items() if k != "assignments"}, "assignments": assignments})
    return {"reminder_after": current["reminder_after"], "reminder_after_label": label, "courses": out}


def snooze(assignment_ids: list[int], duration: str):
    """
    Stop reminding about these assignments: for this run of the program ("session"), or for
    "1_week" / "1_month". Raises ValueError for an unknown duration.
    """
    if duration not in SNOOZE_OPTIONS:
        raise ValueError(f"Unknown snooze duration {duration!r}")
    ids = [int(i) for i in assignment_ids]
    if duration == "session":
        _snoozed_this_run.update(ids)
        return
    months, days = SNOOZE_OPTIONS[duration]
    until = (_add_months(_now(), months) + timedelta(days=days)).isoformat(timespec="seconds")
    with _lock:
        data = _read_json(REMINDERS_FILE)
        snoozed = data.get("snoozed_until")
        if not isinstance(snoozed, dict):
            snoozed = {}
        for i in ids:
            snoozed[str(i)] = until
        data["snoozed_until"] = snoozed
        _write_json(REMINDERS_FILE, data)


def forget_assignment(assignment_id: int):
    """The assignment was deleted: drop its snooze."""
    _snoozed_this_run.discard(assignment_id)
    with _lock:
        data = _read_json(REMINDERS_FILE)
        snoozed = data.get("snoozed_until")
        if isinstance(snoozed, dict) and str(assignment_id) in snoozed:
            del snoozed[str(assignment_id)]
            _write_json(REMINDERS_FILE, data)
