"""
Fetching an assignment from Ans for the Add pop-up on the landing page, with progress reporting.

One retrieval = one assignment. It runs in background threads: one fetches the answers
(AnsResponseFetcher), one hands each fetched student to the edit distance computation
(editdistance.main.start), whose jobs run on the Flask executor. The progress lives only in
memory, so after a restart of the program an unfinished retrieval is gone; its assignment is then
marked as incomplete (meta.json "retrieval_state") so the landing page can say so.

The API key is only used for the requests to Ans: it is never written to disk or to the log,
and it is forgotten when the retrieval ends.

    start(api_key, assignment_id, overwrite)   check the key and id with Ans, then start
    get_retrievals()                           running ones + recently finished ones (for the landing page)
    active_ids()                               assignments that are being fetched right now
    dismiss(assignment_id)                     forget a finished retrieval (after the user saw its message)
"""
import logging
import sys
import threading
import time
from pathlib import Path
from queue import Queue
from threading import Event, Lock

import requests
from flask import current_app
from flask_executor import Executor

from src.dataviewer import store

logger = logging.getLogger(__name__)

# Used when app.py does not define BASE_URL / DELAY / LIMIT (its command line arguments).
DEFAULT_BASE_URL = "https://ans.app/api/v2"
DEFAULT_DELAY = 0.2
DEFAULT_LIMIT = 20

# How long a retrieval that finished without problems stays in get_retrievals(), so that a page
# that polls every few seconds sees that it finished.
KEEP_FINISHED_SECONDS = 60

_response_dir: Path | None = None
_results_dir: Path | None = None
_executor: Executor | None = None

_lock = Lock()
# assignment id -> _Retrieval (running, or finished and not dismissed yet)
_retrievals: dict[int, "_Retrieval"] = {}


class RetrievalError(Exception):
    """
    A retrieval could not be started. `status` is the HTTP status for the API answer,
    `code` tells the frontend what happened, `field` which input is wrong (if any).
    """

    def __init__(self, message: str, status: int = 400, code: str = "invalid", field: str | None = None,
                 **extra):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.field = field
        self.extra = extra

    def to_json(self) -> dict:
        out = {"error": self.message, "code": self.code, **self.extra}
        if self.field:
            out["field"] = self.field
        return out


def init(response_dir: Path, results_dir: Path, executor: Executor):
    global _response_dir, _results_dir, _executor
    _response_dir = Path(response_dir)
    _results_dir = Path(results_dir)
    _executor = executor


def _settings() -> tuple[str, float, int]:
    """
    The Ans server, delay between requests and page size, as given to app.py on the command line.
    app.py keeps them in module variables of the script it runs (__main__), so read them from there.
    """
    main = sys.modules.get("__main__")
    base_url = getattr(main, "BASE_URL", None) or DEFAULT_BASE_URL
    delay = getattr(main, "DELAY", None)
    limit = getattr(main, "LIMIT", None)
    return (base_url.rstrip("/"),
            DEFAULT_DELAY if delay is None else float(delay),
            DEFAULT_LIMIT if limit is None else int(limit))


def _now() -> float:
    return time.time()


class _Retrieval:
    def __init__(self, assignment_id: int, name: str, overwrite: bool):
        self.assignment_id = assignment_id
        self.name = name
        self.overwrite = overwrite
        self.state = "running"          # running | done | error
        self.phase = "starting"         # starting | questions | answers | names | computing | finished
        self.students_total: int | None = None
        self.students_fetched = 0
        self.batches_queued = 0
        self.batches_done = 0
        self.n_answers = 0
        self.failed_requests = 0
        self.message: str | None = None  # shown on the card when it finished with a problem
        self.started_at = _now()
        self.finished_at: float | None = None
        self.lock = Lock()

    # ------------------------------------------------------------ progress callbacks (background threads)

    def on_fetch_progress(self, event: str, **data):
        with self.lock:
            if event == "questions":
                self.phase = "questions"
            elif event == "results":
                self.phase = "answers"
                self.students_total = int(data.get("total") or 0)
            elif event == "result_done":
                self.students_fetched += 1
            elif event == "batch_queued":
                self.batches_queued += 1

    def on_batch_done(self):
        with self.lock:
            self.batches_done += 1

    def set_phase(self, phase: str):
        with self.lock:
            self.phase = phase

    def finish(self, state: str, message: str | None = None):
        with self.lock:
            self.state = state
            self.phase = "finished"
            self.message = message
            self.finished_at = _now()

    # ------------------------------------------------------------ for the API

    def to_json(self) -> dict:
        with self.lock:
            total = self.students_total
            # Fetching a student's answers and computing their edit distances count as half each.
            if self.state != "running":
                fraction = 1.0
            elif not total:
                fraction = None  # not known yet: the page shows a moving bar
            else:
                fraction = (min(self.students_fetched, total) + min(self.batches_done, total)) / (2 * total)
                fraction = min(fraction, 0.99)

            return {
                "assignment_id": self.assignment_id,
                "name": self.name,
                "overwrite": self.overwrite,
                "state": self.state,
                "phase": self.phase,
                "students_total": total,
                "students_fetched": self.students_fetched,
                "students_computed": self.batches_done,
                "students_queued": self.batches_queued,
                "n_answers": self.n_answers,
                "failed_requests": self.failed_requests,
                "fraction": fraction,
                "message": self.message,
                "started_at": self.started_at,
                "finished_at": self.finished_at,
                "elapsed": (self.finished_at or _now()) - self.started_at,
            }


# ----------------------------------------------------------------------------------------------
# Starting
# ----------------------------------------------------------------------------------------------

def _check_with_ans(base_url: str, api_key: str, assignment_id: int) -> dict:
    """
    Ask Ans for the assignment, so a wrong key or id is reported in the pop-up right away
    instead of failing in the background. Returns the assignment as Ans describes it.
    """
    try:
        response = requests.get(f"{base_url}/assignments/{assignment_id}",
                                headers={"Authorization": f"Bearer {api_key}"}, timeout=20)
    except requests.RequestException as e:
        raise RetrievalError(f"Could not reach Ans ({e.__class__.__name__}). Check your internet connection.",
                             status=502, code="unreachable")

    if response.status_code == 200:
        try:
            data = response.json()
        except ValueError:
            data = {}
        return data if isinstance(data, dict) else {}
    if response.status_code == 401:
        raise RetrievalError("Ans did not accept this API key. Check that you copied all of it and that it "
                             "has not expired.", code="ans", field="api_key")
    if response.status_code == 403:
        raise RetrievalError(f"This API key has no access to assignment {assignment_id}.",
                             code="ans", field="assignment_id")
    if response.status_code == 404:
        raise RetrievalError(f"Ans has no assignment with id {assignment_id} (or this API key cannot see it).",
                             code="ans", field="assignment_id")
    if response.status_code == 429:
        raise RetrievalError("Ans is getting too many requests right now. Try again in a minute.",
                             status=503, code="ans")
    raise RetrievalError(f"Ans answered with an unexpected status ({response.status_code}).",
                         status=502, code="ans")


def start(api_key: str, assignment_id: int, overwrite: bool = False) -> dict:
    """
    Start fetching an assignment. Raises RetrievalError when it cannot start, for example because it
    is already loaded and `overwrite` is not set (code "loaded"), or Ans does not accept the key or id.
    """
    if _response_dir is None:
        raise RetrievalError("The program is not initialised yet.", status=500, code="internal")

    api_key = (api_key or "").strip()
    if not api_key:
        raise RetrievalError("Fill in your Ans API key.", field="api_key")

    with _lock:
        current = _retrievals.get(assignment_id)
        if current is not None and current.state == "running":
            raise RetrievalError(f"{current.name} is already being fetched.", status=409, code="busy",
                                 field="assignment_id")

    if not overwrite and store.has_answers(assignment_id):
        raise RetrievalError("This assignment is already loaded.", status=409, code="loaded",
                             name=store.assignment_name(assignment_id))

    base_url, delay, limit = _settings()
    ans_assignment = _check_with_ans(base_url, api_key, assignment_id)
    name = ans_assignment.get("name") or store.assignment_name(assignment_id) or f"Assignment {assignment_id}"

    with _lock:
        current = _retrievals.get(assignment_id)
        if current is not None and current.state == "running":  # started meanwhile in another tab
            raise RetrievalError(f"{current.name} is already being fetched.", status=409, code="busy",
                                 field="assignment_id")
        retrieval = _Retrieval(assignment_id, name, overwrite)
        _retrievals[assignment_id] = retrieval

    try:
        store.write_meta(_response_dir / str(assignment_id), assignment_id=assignment_id,
                         assignment_name=ans_assignment.get("name"), course_id=ans_assignment.get("course_id"),
                         retrieval_state="running")
    except Exception as e:
        logger.warning(f"Could not write meta.json for assignment {assignment_id}: {e}")

    app = current_app._get_current_object()
    thread = threading.Thread(target=_run, args=(app, retrieval, api_key, base_url, delay, limit),
                              name=f"retrieval-{assignment_id}", daemon=True)
    thread.start()
    logger.info(f"Started retrieval of assignment {assignment_id} ({name}){' (overwrite)' if overwrite else ''}")
    return retrieval.to_json()


def _run(app, retrieval: _Retrieval, api_key: str, base_url: str, delay: float, limit: int):
    # imported here: ans_response_fetcher imports store, which would make a cycle at import time
    from src.ans_response_fetcher import AnsResponseFetcher
    from src.editdistance import main as ed_manager

    assignment_id = retrieval.assignment_id
    stop_event = Event()
    job_queue = Queue()

    def compute():
        try:
            # The Flask executor copies the request context into its jobs, so it needs one to submit them.
            # These threads are plain threads (not executor jobs) so that they do not take up executor
            # workers that the edit distance jobs need.
            with app.test_request_context():
                    ed_manager.start(_executor, _results_dir, stop_event, job_queue, __name__,
                                 on_job_done=retrieval.on_batch_done)
        except Exception as e:
            logger.exception(f"Edit distance loop for assignment {assignment_id} failed: {e}")

    compute_thread = threading.Thread(target=compute, name=f"retrieval-{assignment_id}-compute", daemon=True)
    compute_thread.start()

    try:
        fetcher = AnsResponseFetcher(api_key, delay, limit)
        n_answers, failed = fetcher.run(base_url, [assignment_id], _response_dir.parent, _response_dir, None,
                                        job_queue, progress=retrieval.on_fetch_progress)
        retrieval.n_answers = n_answers
        retrieval.failed_requests = len(failed)

        retrieval.set_phase("names")
        fetcher.fetch_unknown_names(_response_dir, base_url, [assignment_id])
        del fetcher  # forget the API key
    except Exception as e:
        logger.exception(f"Retrieval of assignment {assignment_id} failed: {e}")
        stop_event.set()
        _finish(retrieval, "error", f"Something went wrong while fetching: {e}. See the log for details.")
        return
    finally:
        stop_event.set()

    retrieval.set_phase("computing")
    compute_thread.join()
    # wait for the edit distance jobs that were handed to the executor
    while True:
        with retrieval.lock:
            if retrieval.batches_done >= retrieval.batches_queued:
                break
        time.sleep(0.5)

    if retrieval.n_answers == 0 and retrieval.failed_requests > 0:
        _finish(retrieval, "error", "Could not fetch any answers of this assignment (Ans sent none, or the "
                                    "requests failed). See the log for details.")
    elif retrieval.n_answers == 0:
        _finish(retrieval, "done", "This assignment has no answers to open questions, so there is nothing to show.")
    elif retrieval.failed_requests > 0:
        n = retrieval.failed_requests
        _finish(retrieval, "done", f"Finished, but {n} request{'s' if n != 1 else ''} to Ans failed, so some "
                                   f"answers may be missing. See the log for details.")
    else:
        _finish(retrieval, "done")


def _finish(retrieval: _Retrieval, state: str, message: str | None = None):
    assignment_id = retrieval.assignment_id
    try:
        store.write_meta(_response_dir / str(assignment_id),
                         retrieval_state="done" if state == "done" else "failed")
    except Exception as e:
        logger.warning(f"Could not write meta.json for assignment {assignment_id}: {e}")

    # Pages read the new answers from disk again
    store.clear_cache()
    try:
        from src.dataviewer import responses
        responses.reinit()
    except Exception as e:
        logger.warning(f"Could not refresh the old viewer after fetching assignment {assignment_id}: {e}")

    retrieval.finish(state, message)
    logger.info(f"Retrieval of assignment {assignment_id} finished: {state}{f' ({message})' if message else ''}")


# ----------------------------------------------------------------------------------------------
# Status
# ----------------------------------------------------------------------------------------------

def _visible(retrieval: _Retrieval, now: float) -> bool:
    if retrieval.state == "running" or retrieval.message:
        return True  # running, or finished with something the user should read (until dismissed)
    return retrieval.finished_at is not None and now - retrieval.finished_at < KEEP_FINISHED_SECONDS


def get_retrievals() -> list[dict]:
    """
    Running retrievals and recently finished ones, oldest first.
    """
    now = _now()
    with _lock:
        for assignment_id in [a for a, r in _retrievals.items() if not _visible(r, now)]:
            del _retrievals[assignment_id]
        current = sorted(_retrievals.values(), key=lambda r: r.started_at)
    return [r.to_json() for r in current]


def active_ids() -> set[int]:
    with _lock:
        return {a for a, r in _retrievals.items() if r.state == "running"}


def is_active(assignment_id: int) -> bool:
    return assignment_id in active_ids()


def dismiss(assignment_id: int) -> bool:
    """
    Forget a finished retrieval. Returns False if there is none; raises RetrievalError if it is still running.
    """
    with _lock:
        retrieval = _retrievals.get(assignment_id)
        if retrieval is None:
            return False
        if retrieval.state == "running":
            raise RetrievalError("This assignment is still being fetched.", status=409, code="busy")
        del _retrievals[assignment_id]
        return True
