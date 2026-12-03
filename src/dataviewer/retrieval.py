"""
Fetching an assignment from Ans for the Add pop-up on the landing page, with progress reporting.

One retrieval = one assignment. It runs in background threads: one fetches the answers
(AnsResponseFetcher), one hands each fetched student to the edit distance computation, whose jobs run on
the Flask executor. The progress shown on the page lives only in memory; meta.json's "retrieval_state"
says how far it got, so after a restart of the program the landing page can show the assignment as
incomplete:
    "fetching"   fetching from Ans (store.incomplete_stage: "fetch" when the program stopped here)
    "computing"  everything is fetched, computing the edit distances ("compute")
    "done"       complete
    "failed"     fetching failed ("fetch")

What was already done is kept on disk, so an incomplete assignment can resume where it stopped:
  - <response_dir>/<assignment>/progress.json (_Progress) remembers which result is each student's original
    (peer-reviewed assignments have copies) and which students were fetched completely, with their answer
    files. A student that is not in there (for example because the program stopped halfway through them,
    or a request failed) is fetched again.
  - the edit distances of a student are computed if any of their result files is missing or older than
    the answer it belongs to (_batch_computed), so a student whose computation did not finish is
    computed again.

A running retrieval can be paused (no new requests to Ans, no new edit distance jobs; what is running
finishes) and continued, and a paused one can be stopped and deleted (cancel()).

The API key is never written to the log. Once Ans accepts it, ans_keys.py remembers it as the last
successful key and as the key of this assignment until it is complete, when the setting "Remember API key"
allows it. Otherwise resuming an incomplete assignment asks for a key.

    start(api_key, assignment_id, overwrite)   check the key and id with Ans, then start
    retry(assignment_id, api_key=None)         resume an incomplete assignment (see there)
    recompute(assignment_id)                   compute the missing edit distances from the answers on disk
    pause(assignment_id) / unpause(...)        pause or continue a running retrieval
    cancel(assignment_id)                      stop a paused retrieval (the caller deletes the assignment)
    get_retrievals()                           running ones + recently finished ones (for the landing page)
    active_ids()                               assignments that are being fetched right now
    dismiss(assignment_id)                     forget a finished retrieval (after the user saw its message)
"""
import json
import logging
import os
import sys
import threading
import time
from pathlib import Path
from queue import Empty, Queue
from threading import Condition, Event, Lock

import requests
from flask import current_app
from flask_executor import Executor

from src.dataviewer import ans_keys, store

logger = logging.getLogger(__name__)

# Used when app.py does not define BASE_URL / DELAY / LIMIT (its command line arguments).
DEFAULT_BASE_URL = "https://ans.app/api/v2"
DEFAULT_DELAY = 0.2
DEFAULT_LIMIT = 20

# How long a retrieval that finished without problems stays in get_retrievals(), so that a page
# that polls every few seconds sees that it finished.
KEEP_FINISHED_SECONDS = 60

# How long cancel() waits for a paused retrieval to stop (a request to Ans or an edit distance job that was
# running when it was paused has to finish first).
CANCEL_TIMEOUT_SECONDS = 120

PROGRESS_FILE = "progress.json"

_response_dir: Path | None = None
_results_dir: Path | None = None
_executor: Executor | None = None

_lock = Lock()
# assignment id -> _Retrieval (running, or finished and not dismissed yet)
_retrievals: dict[int, "_Retrieval"] = {}


class Cancelled(BaseException):
    """
    Raised in the fetching thread when a paused retrieval is stopped. A BaseException, so that the
    `except Exception` blocks in the fetcher (which count a failed request and continue) let it through.
    """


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
    def __init__(self, assignment_id: int, name: str, overwrite: bool, kind: str = "fetch", resume: bool = False):
        self.assignment_id = assignment_id
        self.name = name
        self.overwrite = overwrite
        self.kind = kind                # fetch (from Ans, then compute) | compute (only the edit distances)
        self.resume = resume            # continues an incomplete assignment where it stopped
        self.state = "running"          # running | done | error | cancelled
        self.phase = "starting"         # starting | questions | answers | names | computing | finished
        self.students_total: int | None = None
        self.students_fetched = 0
        self.batches_queued = 0
        self.batches_done = 0
        self.n_answers = 0
        self.failed_requests = 0
        self.empty_histories = 0         # answers Ans has no snapshots of (skipped, not failed)
        self.message: str | None = None  # shown on the card when it finished with a problem
        self.started_at = _now()
        self.finished_at: float | None = None
        self.lock = Lock()
        self.changed = Condition(self.lock)   # notified when paused/cancelled/jobs_running change

        # pausing (see checkpoint() and wait_to_submit())
        self.paused = False
        self.paused_since: float | None = None
        self.paused_total = 0.0          # seconds spent paused before paused_since, left out of "elapsed"
        self.cancelled = False
        self.fetching = kind == "fetch"  # the fetching thread is still busy
        self.fetch_waiting = False       # the fetching thread is waiting because it is paused
        self.jobs_running = 0            # edit distance jobs on the executor
        self.thread: threading.Thread | None = None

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
            if self.paused and self.paused_since is not None:
                self.paused_total += _now() - self.paused_since
            self.paused = False
            self.paused_since = None
            self.state = state
            self.phase = "finished"
            self.message = message
            self.finished_at = _now()
            self.changed.notify_all()

    # ------------------------------------------------------------ pausing

    def checkpoint(self):
        """
        Called by the fetcher before every request to Ans: waits while paused, raises Cancelled when stopped.
        """
        with self.lock:
            if self.paused and not self.cancelled:
                self.fetch_waiting = True
                try:
                    while self.paused and not self.cancelled:
                        self.changed.wait(0.5)
                finally:
                    self.fetch_waiting = False
            if self.cancelled:
                raise Cancelled()

    def fetch_finished(self):
        with self.lock:
            self.fetching = False
            self.changed.notify_all()

    def wait_to_submit(self, max_running: int) -> bool:
        """
        Wait until a new edit distance job may start: not paused, and fewer than `max_running` jobs running.
        Returns False when the retrieval was stopped.
        """
        with self.lock:
            while not self.cancelled and (self.paused or self.jobs_running >= max_running):
                self.changed.wait(0.5)
            if self.cancelled:
                return False
            self.jobs_running += 1
            return True

    def job_finished(self, counted: bool = True):
        with self.lock:
            self.jobs_running -= 1
            if counted:
                self.batches_done += 1
            self.changed.notify_all()

    def wait_for_jobs(self):
        with self.lock:
            while self.jobs_running > 0:
                self.changed.wait(0.5)

    def set_paused(self, paused: bool):
        with self.lock:
            if self.state != "running" or self.cancelled or paused == self.paused:
                return
            if paused:
                self.paused_since = _now()
            elif self.paused_since is not None:
                self.paused_total += _now() - self.paused_since
                self.paused_since = None
            self.paused = paused
            self.changed.notify_all()

    def cancel(self):
        with self.lock:
            self.cancelled = True
            self.changed.notify_all()

    # ------------------------------------------------------------ for the API

    def to_json(self) -> dict:
        with self.lock:
            total = self.students_total
            # Fetching a student's answers and computing their edit distances count as half each.
            if self.state != "running":
                fraction = 1.0
            elif not total:
                fraction = None  # not known yet: the page shows a moving bar
            elif self.kind == "compute":
                fraction = min(self.batches_done / total, 0.99)
            else:
                fraction = (min(self.students_fetched, total) + min(self.batches_done, total)) / (2 * total)
                fraction = min(fraction, 0.99)

            end = self.finished_at or _now()
            paused_for = self.paused_total + (end - self.paused_since if self.paused_since is not None else 0)
            # paused, but a request to Ans or an edit distance job is still finishing
            busy = (self.fetching and not self.fetch_waiting) or self.jobs_running > 0

            return {
                "assignment_id": self.assignment_id,
                "name": self.name,
                "overwrite": self.overwrite,
                "kind": self.kind,
                "resume": self.resume,
                "state": self.state,
                "phase": self.phase,
                "paused": self.paused,
                "pausing": self.paused and busy,
                "students_total": total,
                "students_fetched": self.students_fetched,
                "students_computed": self.batches_done,
                "students_queued": self.batches_queued,
                "n_answers": self.n_answers,
                "failed_requests": self.failed_requests,
                "empty_histories": self.empty_histories,
                # finished, but some requests to Ans failed: the page offers the log, re-fetching and ignoring
                "warning": "failed_requests" if self.state == "done" and self.failed_requests > 0 else None,
                "fraction": fraction,
                "message": self.message,
                "started_at": self.started_at,
                "finished_at": self.finished_at,
                # time spent on it, without the time it was paused
                "elapsed": max(0.0, end - self.started_at - paused_for),
            }


class _Progress:
    """
    What a fetch of an assignment already did, in <response_dir>/<assignment>/progress.json, so that it can
    resume there after the program was closed (passed to AnsResponseFetcher.run as `tracker`):

        {"selected": {"<student key>": <result id>},          the original result of each student
         "fetched":  {"<result id>": ["<answer file>", ...]}}  students fetched completely, with their answer
                                                                files (relative to response_dir)

    A student is only marked fetched after all their answers were written, and is fetched again when any
    of the files is gone. Written after every student (small file, replaced atomically).
    """

    def __init__(self, response_dir: Path, assignment_id: int, fresh: bool):
        self.response_dir = response_dir
        self.path = response_dir / str(assignment_id) / PROGRESS_FILE
        self.lock = Lock()
        self.data = {"selected": {}, "fetched": {}}
        if fresh:
            self.clear()
        else:
            self.data = self._read()

    def _read(self) -> dict:
        data = {}
        try:
            if self.path.exists():
                with open(self.path, "r", encoding="utf-8") as file:
                    data = json.load(file)
        except (OSError, ValueError) as e:
            logger.warning(f"Could not read {self.path.name}; fetching everything again: {e}")
            data = {}
        if not isinstance(data, dict):
            data = {}
        selected = data.get("selected") if isinstance(data.get("selected"), dict) else {}
        fetched = data.get("fetched") if isinstance(data.get("fetched"), dict) else {}
        return {"selected": selected, "fetched": fetched}

    def _write(self):
        try:
            os.makedirs(self.path.parent, exist_ok=True)
            tmp = self.path.with_name(self.path.name + ".tmp")
            with open(tmp, "w", encoding="utf-8") as file:
                json.dump(self.data, file)
            os.replace(tmp, self.path)
        except OSError as e:
            logger.warning(f"Could not save the progress of assignment {self.path.parent.name}: {e}")

    def clear(self):
        with self.lock:
            self.data = {"selected": {}, "fetched": {}}
            try:
                self.path.unlink(missing_ok=True)
            except OSError as e:
                logger.warning(f"Could not remove {self.path}: {e}")

    # ------------------------------------------------------------ used by the fetcher

    def selected(self, student_key: str) -> int | None:
        with self.lock:
            value = self.data["selected"].get(student_key)
        return value if isinstance(value, int) else None

    def select(self, student_key: str, result_id: int):
        with self.lock:
            self.data["selected"][student_key] = result_id
            self._write()

    def fetched(self, result_id: int) -> list[dict] | None:
        """
        The answer files of a student that was fetched completely before, or None if it has to be fetched
        (again): it was not fetched completely, or one of its files is gone.
        """
        with self.lock:
            files = self.data["fetched"].get(str(result_id))
        if not isinstance(files, list):
            return None
        out = []
        for rel in files:
            path = self.response_dir / rel
            if not isinstance(rel, str) or not path.is_file():
                return None
            out.append({"base_path": self.response_dir, "rel_file_path": Path(rel)})
        return out

    def mark_fetched(self, result_id: int, response_paths: list[dict]):
        files = [Path(p["rel_file_path"]).as_posix() for p in response_paths]
        with self.lock:
            self.data["fetched"][str(result_id)] = files
            self._write()


def _batch_computed(batch: list[dict]) -> bool:
    """
    Whether the edit distances of a student's answers are on disk: every answer has a result file that is
    at least as new as the answer itself (an answer fetched again afterwards needs computing again).
    """
    if _results_dir is None:
        return False
    try:
        for item in batch:
            response = Path(item["base_path"]) / item["rel_file_path"]
            result = _results_dir / item["rel_file_path"]
            if not result.is_file() or result.stat().st_mtime < response.stat().st_mtime:
                return False
    except OSError:
        return False
    return True


def _max_running_jobs() -> int:
    # as many edit distance jobs at a time as the executor has workers, so that pausing takes effect soon
    inner = getattr(_executor, "_executor", None)
    workers = getattr(inner, "_max_workers", None)
    return max(1, int(workers)) if workers else 4


def _compute_loop(retrieval: "_Retrieval", job_queue: Queue, fetch_done: Event):
    """
    Hands the students on `job_queue` to the executor, one edit distance job each, until `fetch_done` is set
    and the queue is empty, then waits for the jobs. Skips students whose edit distances are on disk
    already. While paused no new jobs start. Must run inside a (test) request context: the Flask executor
    copies it into its jobs.
    """
    from src.editdistance.algorithms.edit_distance import add_to_running_jobs, compute_edit_distances_batch

    def run_job(batch: list[dict]):
        try:
            compute_edit_distances_batch("improved", batch[0]["base_path"], batch, _results_dir)
        finally:
            retrieval.job_finished()

    max_running = _max_running_jobs()
    while not retrieval.cancelled:
        try:
            job = job_queue.get(timeout=0.3)
        except Empty:
            if fetch_done.is_set():
                break
            continue

        batch = job.get("response_paths") or []
        if not batch or _batch_computed(batch):
            retrieval.on_batch_done()
            continue
        if not retrieval.wait_to_submit(max_running):
            break   # stopped
        add_to_running_jobs(1)   # compute_edit_distances_batch counts itself down
        try:
            _executor.submit(run_job, batch)
        except Exception:
            add_to_running_jobs(-1)
            retrieval.job_finished(counted=False)
            raise

    retrieval.wait_for_jobs()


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


def start(api_key: str, assignment_id: int, overwrite: bool = False, resume: bool = False) -> dict:
    """
    Start fetching an assignment. Raises RetrievalError when it cannot start, for example because it
    is already loaded and `overwrite` is not set (code "loaded"), or Ans does not accept the key or id.
    With `resume`, students that an earlier attempt fetched completely (progress.json) are not fetched again.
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
    ans_keys.remember(assignment_id, api_key)
    name = ans_assignment.get("name") or store.assignment_name(assignment_id) or f"Assignment {assignment_id}"

    with _lock:
        current = _retrievals.get(assignment_id)
        if current is not None and current.state == "running":  # started meanwhile in another tab
            raise RetrievalError(f"{current.name} is already being fetched.", status=409, code="busy",
                                 field="assignment_id")
        retrieval = _Retrieval(assignment_id, name, overwrite, resume=resume)
        _retrievals[assignment_id] = retrieval

    try:
        store.write_meta(_response_dir / str(assignment_id), assignment_id=assignment_id,
                         assignment_name=ans_assignment.get("name"), course_id=ans_assignment.get("course_id"),
                         retrieval_state="fetching")
    except Exception as e:
        logger.warning(f"Could not write meta.json for assignment {assignment_id}: {e}")

    app = current_app._get_current_object()
    thread = threading.Thread(target=_run, args=(app, retrieval, api_key, base_url, delay, limit),
                              name=f"retrieval-{assignment_id}", daemon=True)
    retrieval.thread = thread
    thread.start()
    logger.info(f"Started retrieval of assignment {assignment_id} ({name})"
                f"{' (resuming)' if resume else (' (overwrite)' if overwrite else '')}")
    return retrieval.to_json()


def _run(app, retrieval: _Retrieval, api_key: str, base_url: str, delay: float, limit: int):
    # imported here: ans_response_fetcher imports store, which would make a cycle at import time
    from src.ans_response_fetcher import AnsResponseFetcher

    assignment_id = retrieval.assignment_id
    fetch_done = Event()
    job_queue = Queue()
    tracker = _Progress(_response_dir, assignment_id, fresh=not retrieval.resume)

    def compute():
        try:
            # The Flask executor copies the request context into its jobs, so it needs one to submit them.
            # These threads are plain threads (not executor jobs) so that they do not take up executor
            # workers that the edit distance jobs need.
            with app.test_request_context():
                _compute_loop(retrieval, job_queue, fetch_done)
        except Exception as e:
            logger.exception(f"Edit distance loop for assignment {assignment_id} failed: {e}")

    compute_thread = threading.Thread(target=compute, name=f"retrieval-{assignment_id}-compute", daemon=True)
    compute_thread.start()

    try:
        fetcher = AnsResponseFetcher(api_key, delay, limit)
        n_answers, failed = fetcher.run(base_url, [assignment_id], _response_dir.parent, _response_dir, None,
                                        job_queue, progress=retrieval.on_fetch_progress,
                                        control=retrieval, tracker=tracker)
        retrieval.n_answers = n_answers
        retrieval.failed_requests = len(failed)
        retrieval.empty_histories = fetcher.n_empty_histories

        retrieval.set_phase("names")
        fetcher.fetch_unknown_names(_response_dir, base_url, [assignment_id])
        del fetcher  # forget the API key
    except Cancelled:
        fetch_done.set()
        retrieval.fetch_finished()
        compute_thread.join()
        _cancelled(retrieval)
        return
    except Exception as e:
        logger.exception(f"Retrieval of assignment {assignment_id} failed: {e}")
        retrieval.cancel()   # no new edit distance jobs
        fetch_done.set()
        retrieval.fetch_finished()
        compute_thread.join()
        _finish(retrieval, "error", f"Something went wrong while fetching: {e}. See the log for details.")
        return
    finally:
        fetch_done.set()
        retrieval.fetch_finished()

    retrieval.set_phase("computing")
    # Everything is fetched: if the program stops from here on, only the edit distances need computing again.
    if not (retrieval.n_answers == 0 and retrieval.failed_requests > 0):
        try:
            store.write_meta(_response_dir / str(assignment_id), retrieval_state="computing")
        except Exception as e:
            logger.warning(f"Could not write meta.json for assignment {assignment_id}: {e}")
    # the loop waits for the edit distance jobs it handed to the executor
    compute_thread.join()
    if retrieval.cancelled:
        _cancelled(retrieval)
        return

    if retrieval.n_answers == 0 and retrieval.failed_requests > 0:
        _finish(retrieval, "error", "Could not fetch any answers of this assignment (Ans sent none, or the "
                                    "requests failed). See the log for details.")
    elif retrieval.n_answers == 0:
        _finish(retrieval, "done", "This assignment has no answers to open questions, so there is nothing to show.")
    elif retrieval.failed_requests > 0:
        n = retrieval.failed_requests
        _finish(retrieval, "done", f"Finished, but {n} request{'s' if n != 1 else ''} to Ans failed, so some "
                                   f"answers may be missing. Check the log to see which ones, or fetch it "
                                   f"again from scratch.")
    else:
        _finish(retrieval, "done")


def _cancelled(retrieval: _Retrieval):
    """
    A paused retrieval was stopped (cancel()): forget it. The caller of cancel() deletes the assignment.
    """
    retrieval.finish("cancelled")
    with _lock:
        if _retrievals.get(retrieval.assignment_id) is retrieval:
            del _retrievals[retrieval.assignment_id]
    logger.info(f"Retrieval of assignment {retrieval.assignment_id} was stopped.")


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

    if state == "done":
        ans_keys.forget_assignment(assignment_id)   # complete: resuming is not needed anymore
        try:
            (_response_dir / str(assignment_id) / PROGRESS_FILE).unlink(missing_ok=True)
        except OSError as e:
            logger.warning(f"Could not remove the progress file of assignment {assignment_id}: {e}")
        # Summarise the answers now, while the progress card is still shown, so "View answers" opens quickly
        store.warm_up(assignment_id)

    retrieval.finish(state, message)
    logger.info(f"Retrieval of assignment {assignment_id} finished: {state}{f' ({message})' if message else ''}")


# ----------------------------------------------------------------------------------------------
# Incomplete assignments
# ----------------------------------------------------------------------------------------------

def retry(assignment_id: int, api_key: str | None = None) -> dict:
    """
    "Resume" on an incomplete assignment: continue where the previous attempt stopped.

    Stopped while computing edit distances: compute the ones that are missing from the answers on disk.
    Stopped while fetching: fetch what was not fetched completely yet (see _Progress), with `api_key` when
    given. Otherwise with the key of the previous attempt, or the last successful key (when the setting
    "Remember API key" kept them). Raises RetrievalError with code "retry_failed" when no key was given and
    no remembered key works (or none is remembered), so the page asks for one. Errors about a given key,
    and other errors (Ans unreachable, too many requests), are raised as they are.
    """
    stage = store.get_incomplete_stage(assignment_id)
    if stage is None:
        if store.has_answers(assignment_id):
            raise RetrievalError("This assignment is not incomplete (anymore).", status=409, code="complete")
        raise RetrievalError(f"Unknown assignment {assignment_id}.", status=404, code="unknown")

    if stage == "compute":
        return recompute(assignment_id)

    api_key = (api_key or "").strip()
    if api_key:
        return start(api_key, assignment_id, overwrite=True, resume=True)

    keys = []
    for key in (ans_keys.for_assignment(assignment_id), ans_keys.last_successful()):
        if key and key not in keys:
            keys.append(key)

    for key in keys:
        try:
            return start(key, assignment_id, overwrite=True, resume=True)
        except RetrievalError as e:
            # Ans does not accept this key (anymore), or it cannot see this assignment: try the next one
            if e.code == "ans" and e.field in ("api_key", "assignment_id"):
                logger.info(f"Resuming assignment {assignment_id}: a remembered API key was not accepted ({e.status}).")
                continue
            raise

    raise RetrievalError("No stored API key works for this assignment. Fill in your Ans API key to resume.",
                         status=409, code="retry_failed", assignment_id=assignment_id,
                         had_keys=bool(keys))


def recompute(assignment_id: int) -> dict:
    """
    Compute the edit distances of an assignment that are missing (or older than their answer) from the
    answers on disk (no Ans requests).
    """
    if _response_dir is None:
        raise RetrievalError("The program is not initialised yet.", status=500, code="internal")
    if not store.has_answers(assignment_id):
        raise RetrievalError(f"Assignment {assignment_id} has no answers on this computer.", status=404,
                             code="unknown")

    name = store.assignment_name(assignment_id) or f"Assignment {assignment_id}"
    with _lock:
        current = _retrievals.get(assignment_id)
        if current is not None and current.state == "running":
            raise RetrievalError(f"{current.name} is already being fetched.", status=409, code="busy")
        retrieval = _Retrieval(assignment_id, name, overwrite=True, kind="compute")
        _retrievals[assignment_id] = retrieval

    try:
        store.write_meta(_response_dir / str(assignment_id), retrieval_state="computing")
    except Exception as e:
        logger.warning(f"Could not write meta.json for assignment {assignment_id}: {e}")

    app = current_app._get_current_object()
    thread = threading.Thread(target=_run_compute, args=(app, retrieval), name=f"recompute-{assignment_id}",
                              daemon=True)
    retrieval.thread = thread
    thread.start()
    logger.info(f"Started computing the missing edit distances of assignment {assignment_id} ({name})")
    return retrieval.to_json()


def _run_compute(app, retrieval: _Retrieval):
    assignment_id = retrieval.assignment_id
    try:
        retrieval.set_phase("computing")
        batches = store.response_batches(assignment_id)
        with retrieval.lock:
            retrieval.students_total = len(batches)
            retrieval.students_fetched = len(batches)
            retrieval.n_answers = sum(len(b) for b in batches)

        fetch_done = Event()
        job_queue = Queue()
        for batch in batches:
            job_queue.put({"assignment_id": assignment_id, "response_paths": batch})
            retrieval.on_fetch_progress("batch_queued")
        fetch_done.set()   # nothing more comes: the loop ends once it handed out every batch

        with app.test_request_context():
            _compute_loop(retrieval, job_queue, fetch_done)
    except Exception as e:
        logger.exception(f"Computing the edit distances of assignment {assignment_id} failed: {e}")
        retrieval.cancel()
        retrieval.wait_for_jobs()
        # still "computing" in meta.json, so it stays incomplete and can be resumed
        store.clear_cache()
        retrieval.finish("error", f"Something went wrong while computing the edit distances: {e}. "
                                  f"See the log for details.")
        return

    if retrieval.cancelled:
        _cancelled(retrieval)
        return
    _finish(retrieval, "done")


# ----------------------------------------------------------------------------------------------
# Pausing and stopping
# ----------------------------------------------------------------------------------------------

def _running(assignment_id: int) -> _Retrieval:
    with _lock:
        retrieval = _retrievals.get(assignment_id)
    if retrieval is None or retrieval.state != "running":
        raise RetrievalError("This assignment is not being loaded (anymore).", status=409, code="not_running")
    return retrieval


def pause(assignment_id: int) -> dict:
    """
    Pause a running retrieval: no new requests to Ans and no new edit distance jobs. A request or job that
    is running finishes first ("pausing" in its JSON until then).
    """
    retrieval = _running(assignment_id)
    retrieval.set_paused(True)
    logger.info(f"Paused the retrieval of assignment {assignment_id}.")
    return retrieval.to_json()


def unpause(assignment_id: int) -> dict:
    retrieval = _running(assignment_id)
    retrieval.set_paused(False)
    logger.info(f"Continued the retrieval of assignment {assignment_id}.")
    return retrieval.to_json()


def cancel(assignment_id: int):
    """
    Stop a paused retrieval and wait until it stopped, so the caller can delete the assignment.
    Raises RetrievalError when it is not paused, or did not stop within CANCEL_TIMEOUT_SECONDS.
    """
    retrieval = _running(assignment_id)
    if not retrieval.paused:
        raise RetrievalError("Pause loading this assignment before deleting it.", status=409, code="busy")
    retrieval.cancel()
    if retrieval.thread is not None:
        retrieval.thread.join(CANCEL_TIMEOUT_SECONDS)
        if retrieval.thread.is_alive():
            raise RetrievalError("Loading this assignment did not stop in time (a request to Ans or a "
                                 "computation is still running). Try again in a minute.", status=503,
                                 code="busy")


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
