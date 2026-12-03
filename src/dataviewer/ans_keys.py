"""
The Ans API keys the program remembers, in <user_dir>/ans_keys.json:

    {
      "last_successful": "<the key Ans most recently accepted>",
      "assignments": {"<assignment id>": "<the key its last fetch used>"}
    }

Keys are only stored while the setting "Remember API key" is on (settings.py, off by default). While it
is off nothing is stored, not even for assignments that are being loaded at that moment, and turning it
off removes every stored key (the last successful one and those per assignment). When the program
starts with the setting off, any keys still in the file are removed as well.

"last_successful" is filled into the Add pop-up. The key per assignment is kept while that
assignment is not completely fetched, so an incomplete assignment can be loaded again with it;
it is removed once the assignment was fetched completely, or deleted.

The keys are stored as plain text on this computer (in the Data folder, like the answers), and are
never written to the log.
"""
import json
import logging
import os
from pathlib import Path
from threading import Lock

from src.dataviewer import settings

logger = logging.getLogger(__name__)

KEYS_FILE = "ans_keys.json"

_path: Path | None = None
_lock = Lock()


def init(user_dir: Path):
    global _path
    _path = Path(user_dir) / KEYS_FILE


def _read() -> dict:
    if _path is None or not _path.exists():
        return {}
    try:
        with open(_path, "r", encoding="utf-8") as file:
            data = json.load(file)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError) as e:
        logger.warning(f"Could not read the remembered API keys ({_path.name}): {e.__class__.__name__}")
        return {}


def _write(data: dict):
    if _path is None:
        return
    try:
        os.makedirs(_path.parent, exist_ok=True)
        tmp = _path.with_name(_path.name + ".tmp")
        with open(tmp, "w", encoding="utf-8") as file:
            json.dump(data, file, indent=2)
        os.replace(tmp, _path)
    except OSError as e:
        logger.warning(f"Could not save the remembered API keys ({_path.name}): {e.__class__.__name__}")


def last_successful() -> str | None:
    if not settings.remember_api_key():
        return None
    with _lock:
        key = _read().get("last_successful")
    return key if isinstance(key, str) and key else None


def for_assignment(assignment_id: int) -> str | None:
    if not settings.remember_api_key():
        return None
    with _lock:
        key = (_read().get("assignments") or {}).get(str(assignment_id))
    return key if isinstance(key, str) and key else None


def remember(assignment_id: int, api_key: str):
    """
    Ans accepted `api_key` for this assignment: when the setting "Remember API key" is on, remember it
    for the assignment (until it is fetched completely) and as the last successful key. When the
    setting is off, nothing is stored.
    """
    with _lock:
        if not settings.remember_api_key():
            return
        data = _read()
        data["last_successful"] = api_key
        assignments = data.get("assignments")
        if not isinstance(assignments, dict):
            assignments = {}
        assignments[str(assignment_id)] = api_key
        data["assignments"] = assignments
        _write(data)


def forget_assignment(assignment_id: int):
    """
    The assignment no longer needs its key (it was fetched completely, or deleted).
    """
    with _lock:
        data = _read()
        assignments = data.get("assignments")
        if isinstance(assignments, dict) and str(assignment_id) in assignments:
            del assignments[str(assignment_id)]
            _write(data)


def has_stored_keys() -> bool:
    """Whether any key is stored (the last successful one, or one for an assignment)."""
    with _lock:
        data = _read()
    assignments = data.get("assignments")
    return bool(data.get("last_successful")) or (isinstance(assignments, dict) and any(assignments.values()))


def forget_all():
    """
    "Remember API key" was turned off: remove every stored key, the last successful one and those
    of the assignments that are not completely fetched (yet).
    """
    with _lock:
        if _path is not None and _path.exists():
            _write({})


def forget_all_unless_remembered():
    """At start-up: remove keys that are still stored while "Remember API key" is off."""
    if not settings.remember_api_key() and has_stored_keys():
        logger.info("Removing the stored API keys, because \"Remember API key\" is off.")
        forget_all()
