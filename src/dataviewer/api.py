"""
Stateless JSON API for the new frontend.

Every request carries everything it needs (ids, HTML mode), so tabs, refreshes and links are
independent of each other. The old endpoints in routes.py keep working for the current UI.

    GET /api/assignments
        Assignment tree grouped by course, newest first (without assignments that are being fetched),
        plus the retrievals (see GET /api/retrievals).

    GET /api/answers?assignment=<id>[&exercise=<id>[&question=<id>]][&user=<id>|&result=<id>][&flagged=1]
        All answers in that scope (one per student per question), sorted by largest edit,
        plus all flags of the assignment (also those outside the scope).
        user (Ans user id) or result (Ans result id, for students without a user id): only that
        student's answers; flagged=1: only the flagged answers.

    GET /api/answers/<assignment>/<exercise>/<question>/<response>?html=Strip|Keep|Show
        One answer with all its snapshots.

    DELETE /api/assignments/<assignment>
        Remove an assignment's responses, edit distances and flags from disk.

    PUT    /api/flags/<assignment>/<exercise>/<question>/<response>
    DELETE /api/flags/<assignment>/<exercise>/<question>/<response>
        Flag or unflag one student answer. Returns the assignment's flags afterwards.

    GET /api/flags?assignment=<id>[&exercise=<id>[&question=<id>]]
        The flagged students in that scope, each with how many of their answers there are flagged
        (for the flag overview pop-up on the landing page).

    POST /api/retrievals   {"api_key": "...", "assignment_id": 123, "overwrite": false}
        Fetch an assignment from Ans and compute its edit distances in the background (see retrieval.py).
        202 when started. 409 with code "loaded" when it is already loaded and overwrite is false,
        "busy" when it is being fetched already. 400/502/503 with "field" when the key or id is wrong.

    GET /api/retrievals
        Running and recently finished retrievals with their progress.

    DELETE /api/retrievals/<assignment>
        Forget a finished retrieval (after its message was read).

    POST /api/log/open
        Open the program's current log file in the program the computer uses for it (e.g. Notepad).

    POST /api/retrievals/<assignment>/pause
    POST /api/retrievals/<assignment>/resume
        Pause or continue loading an assignment. Returns the retrieval.

    POST /api/assignments/<assignment>/retry   {"api_key": "..."} (optional)
        "Resume" on an incomplete assignment (see retrieval.retry): 202 when started,
        409 with code "retry_failed" when no key was given and no remembered API key works.

    GET /api/ans-key
        The API key Ans most recently accepted (filled into the Add pop-up), or null; "any_stored" says
        whether any key is stored (also those of assignments that are not completely fetched).

    GET /api/settings
    PUT /api/settings   {"<setting>": <value>, ...}
        The settings of the settings pop-up (see settings.py). PUT changes the given ones and returns
        all of them; turning "remember_api_key" off also removes all stored API keys.

    GET /api/reminders
        The courses whose last assignment was added longer ago than the "reminder_after" setting, with
        their assignments that are not snoozed (the pop-up asking to delete old data).

    POST /api/reminders/snooze   {"assignments": [123, ...], "duration": "session" | "1_week" | "1_month"}
        Do not remind about these assignments for this run of the program, a week or a month.

    GET /api/reports/pledge?assignment=<id>
        What the report pop-up starts with: the remembered honor pledge and where it comes from ("source":
        "assignment", "same_course", "other_iteration" or "other_course", see pledges.py) and whether a
        remembered API key can be used ("has_api_key"; otherwise the pop-up asks for one).

    POST /api/reports   {"assignment_id": 1, "user_id": 7, "result_id": 555, "pledge": "...",
                         "remember_pledge": true, "api_key": "..." (optional)}
        The PDF report of one flagged student (see report.py), as a download. The student's name and number
        are asked from Ans with the given or remembered API key; when that does not work the report is
        made without them and the header X-Report-Warning says why. 400 with "field": "api_key" when Ans
        refuses the key, or no key is given and none is remembered.
"""
import logging
import os
import subprocess
import sys
from pathlib import Path

from urllib.parse import quote

from flask import Blueprint, Response, jsonify, request

from src.dataviewer import ans_keys, flags, pledges, report, responses, retrieval, settings, store

api_routes = Blueprint('api_routes', __name__)
logger = logging.getLogger(__name__)


def _error(message: str, status: int):
    return jsonify({"error": message}), status


def _optional_int(name: str) -> int | None:
    value = request.args.get(name)
    if value is None or value == "":
        return None
    try:
        return int(value)
    except ValueError:
        raise ValueError(f"'{name}' should be a number, got {value!r}")


def _assignment_tree() -> dict:
    tree = store.get_assignment_tree()
    # An assignment that is being fetched is shown as a progress card instead (its files are incomplete).
    busy = retrieval.active_ids()
    if busy:
        for course in tree["courses"]:
            course["assignments"] = [a for a in course["assignments"] if a["id"] not in busy]
        tree["courses"] = [c for c in tree["courses"] if c["assignments"]]
    return tree


@api_routes.route("/api/assignments", methods=["GET"])
def assignments():
    try:
        tree = _assignment_tree()
        tree["retrievals"] = retrieval.get_retrievals()
        return jsonify(tree), 200
    except Exception as e:
        logger.exception(e)
        return _error(str(e), 500)


@api_routes.route("/api/answers", methods=["GET"])
def answers():
    try:
        assignment_id = _optional_int("assignment")
        exercise_id = _optional_int("exercise")
        question_id = _optional_int("question")
        user_id = _optional_int("user")
        result_id = _optional_int("result")
    except ValueError as e:
        return _error(str(e), 400)
    flagged_only = request.args.get("flagged") in ("1", "true")

    if assignment_id is None:
        return _error("'assignment' is required", 400)
    if question_id is not None and exercise_id is None:
        return _error("'question' requires 'exercise'", 400)

    try:
        scope = store.get_scope_info(assignment_id, exercise_id, question_id, user_id, result_id, flagged_only)
        return jsonify({
            "scope": scope,
            "answers": store.get_answers(assignment_id, exercise_id, question_id, user_id, result_id, flagged_only),
            "flags": flags.get_flags(assignment_id),
        }), 200
    except KeyError as e:
        return _error(e.args[0], 404)
    except Exception as e:
        logger.exception(e)
        return _error(str(e), 500)


@api_routes.route("/api/answers/<int:assignment_id>/<int:exercise_id>/<int:question_id>/<int:response_id>",
                  methods=["GET"])
def answer(assignment_id: int, exercise_id: int, question_id: int, response_id: int):
    html_mode = request.args.get("html", "Strip")
    try:
        return jsonify(store.get_answer(assignment_id, exercise_id, question_id, response_id, html_mode)), 200
    except ValueError as e:
        return _error(str(e), 400)
    except KeyError as e:
        return _error(e.args[0], 404)
    except Exception as e:
        logger.exception(e)
        return _error(str(e), 500)


@api_routes.route("/api/assignments/<int:assignment_id>", methods=["DELETE"])
def delete_assignment(assignment_id: int):
    if retrieval.is_active(assignment_id):
        # A paused assignment can be deleted: stop loading it first. Otherwise wait until it is done.
        try:
            retrieval.cancel(assignment_id)
        except retrieval.RetrievalError as e:
            if e.code == "not_running":
                pass   # it finished meanwhile
            elif e.status == 409:
                return _error("This assignment is being fetched right now. Pause it or wait until it is done.", 409)
            else:
                return jsonify(e.to_json()), e.status
    try:
        out = store.delete_assignment(assignment_id)
    except KeyError as e:
        return _error(e.args[0], 404)
    except Exception as e:
        logger.exception(e)
        return _error(f"Could not delete assignment {assignment_id}: {e}", 500)

    ans_keys.forget_assignment(assignment_id)
    settings.forget_assignment(assignment_id)
    pledges.forget_assignment(assignment_id)

    # The old viewer keeps its own copy of the tree; rebuild it so it no longer points at deleted files.
    try:
        responses.reinit()
    except Exception as e:
        logger.warning(f"Could not refresh the old viewer after deleting assignment {assignment_id}: {e}")

    return jsonify(out), 200


@api_routes.route("/api/flags", methods=["GET"])
def flagged_students():
    try:
        assignment_id = _optional_int("assignment")
        exercise_id = _optional_int("exercise")
        question_id = _optional_int("question")
    except ValueError as e:
        return _error(str(e), 400)

    if assignment_id is None:
        return _error("'assignment' is required", 400)
    if question_id is not None and exercise_id is None:
        return _error("'question' requires 'exercise'", 400)

    try:
        scope = store.get_scope_info(assignment_id, exercise_id, question_id)
        students = flags.flagged_students(assignment_id, exercise_id, question_id)
        return jsonify({
            "scope": scope,
            "students": students,
            "n_flags": sum(s["n_flags"] for s in students),
        }), 200
    except KeyError as e:
        return _error(e.args[0], 404)
    except Exception as e:
        logger.exception(e)
        return _error(str(e), 500)


@api_routes.route("/api/flags/<int:assignment_id>/<int:exercise_id>/<int:question_id>/<int:response_id>",
                  methods=["PUT", "DELETE"])
def flag(assignment_id: int, exercise_id: int, question_id: int, response_id: int):
    flagged = request.method == "PUT"
    try:
        answer = store.find_answer(assignment_id, exercise_id, question_id, response_id)
        out = flags.set_flag(assignment_id, exercise_id, question_id, response_id, flagged,
                             user_id=answer["user_id"], result_id=answer["result_id"])
    except KeyError as e:
        return _error(e.args[0], 404)
    except Exception as e:
        logger.exception(e)
        return _error(f"Could not {'flag' if flagged else 'unflag'} this answer: {e}", 500)

    return jsonify({"flagged": flagged, "flags": out}), 200


@api_routes.route("/api/retrievals", methods=["GET"])
def retrievals():
    return jsonify({"retrievals": retrieval.get_retrievals()}), 200


@api_routes.route("/api/retrievals", methods=["POST"])
def start_retrieval():
    data = request.get_json(silent=True) or {}

    raw_id = str(data.get("assignment_id", "")).strip()
    if not raw_id.isdigit() or int(raw_id) <= 0:
        return jsonify({"error": "The assignment id is the number in the Ans address of the assignment.",
                        "code": "invalid", "field": "assignment_id"}), 400

    try:
        out = retrieval.start(str(data.get("api_key") or ""), int(raw_id), bool(data.get("overwrite")))
    except retrieval.RetrievalError as e:
        return jsonify(e.to_json()), e.status
    except Exception as e:
        logger.exception(e)
        return _error(f"Could not start fetching: {e}", 500)

    return jsonify({"retrieval": out}), 202


@api_routes.route("/api/retrievals/<int:assignment_id>", methods=["DELETE"])
def dismiss_retrieval(assignment_id: int):
    try:
        retrieval.dismiss(assignment_id)
    except retrieval.RetrievalError as e:
        return jsonify(e.to_json()), e.status
    return jsonify({"retrievals": retrieval.get_retrievals()}), 200


def _log_file() -> Path | None:
    """
    The file the program logs to (app.py sets it up with logging.basicConfig), or None.
    """
    for handler in logging.getLogger().handlers:
        name = getattr(handler, "baseFilename", None)
        if name and Path(name).is_file():
            return Path(name)
    return None


@api_routes.route("/api/log/open", methods=["POST"])
def open_log():
    # The program runs on this computer, so it can open the file for the user.
    path = _log_file()
    if path is None:
        return _error("The program does not write a log file.", 404)
    try:
        for handler in logging.getLogger().handlers:
            handler.flush()
        if sys.platform.startswith("win"):
            os.startfile(str(path))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(path)])
        else:
            subprocess.Popen(["xdg-open", str(path)])
    except Exception as e:
        logger.warning(f"Could not open the log file: {e}")
        return _error(f"Could not open the log file ({e}). You can find it at {path}.", 500)
    return jsonify({"opened": True, "path": str(path)}), 200


@api_routes.route("/api/retrievals/<int:assignment_id>/pause", methods=["POST"])
def pause_retrieval(assignment_id: int):
    try:
        out = retrieval.pause(assignment_id)
    except retrieval.RetrievalError as e:
        return jsonify(e.to_json()), e.status
    return jsonify({"retrieval": out}), 200


@api_routes.route("/api/retrievals/<int:assignment_id>/resume", methods=["POST"])
def unpause_retrieval(assignment_id: int):
    try:
        out = retrieval.unpause(assignment_id)
    except retrieval.RetrievalError as e:
        return jsonify(e.to_json()), e.status
    return jsonify({"retrieval": out}), 200


@api_routes.route("/api/assignments/<int:assignment_id>/retry", methods=["POST"])
def retry_assignment(assignment_id: int):
    data = request.get_json(silent=True) or {}
    try:
        out = retrieval.retry(assignment_id, str(data.get("api_key") or "") or None)
    except retrieval.RetrievalError as e:
        return jsonify(e.to_json()), e.status
    except Exception as e:
        logger.exception(e)
        return _error(f"Could not resume: {e}", 500)
    return jsonify({"retrieval": out}), 202


@api_routes.route("/api/ans-key", methods=["GET"])
def ans_key():
    # only for this computer: the program runs locally and the page is served to localhost
    return jsonify({"api_key": ans_keys.last_successful(), "any_stored": ans_keys.has_stored_keys()}), 200


@api_routes.route("/api/settings", methods=["GET"])
def get_settings():
    return jsonify(settings.get()), 200


@api_routes.route("/api/settings", methods=["PUT"])
def put_settings():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return _error("Send the settings to change as a JSON object.", 400)
    try:
        out = settings.update(data)
    except ValueError as e:
        return _error(str(e), 400)
    if data.get("remember_api_key") is False:
        ans_keys.forget_all()
    return jsonify(out), 200


@api_routes.route("/api/reminders", methods=["GET"])
def reminders():
    try:
        return jsonify(settings.due_reminders(_assignment_tree()["courses"])), 200
    except Exception as e:
        logger.exception(e)
        return _error(str(e), 500)


@api_routes.route("/api/reminders/snooze", methods=["POST"])
def snooze_reminders():
    data = request.get_json(silent=True) or {}
    ids = data.get("assignments")
    if not isinstance(ids, list) or not all(isinstance(i, int) for i in ids):
        return _error("'assignments' should be a list of assignment ids", 400)
    try:
        settings.snooze(ids, str(data.get("duration")))
    except ValueError as e:
        return _error(str(e), 400)
    return jsonify({"snoozed": ids}), 200


def _course_of(assignment_id: int) -> dict | None:
    try:
        return store.get_scope_info(assignment_id)["course"]
    except KeyError:
        return None


def _report_api_key(assignment_id: int) -> str | None:
    # the key that loaded this assignment, else the last one Ans accepted (both only when remembered)
    return ans_keys.for_assignment(assignment_id) or ans_keys.last_successful()


@api_routes.route("/api/reports/pledge", methods=["GET"])
def report_pledge():
    try:
        assignment_id = _optional_int("assignment")
    except ValueError as e:
        return _error(str(e), 400)
    if assignment_id is None:
        return _error("'assignment' is required", 400)
    return jsonify({**pledges.get(assignment_id, _course_of(assignment_id)), "has_api_key": _report_api_key(assignment_id) is not None}), 200


@api_routes.route("/api/reports", methods=["POST"])
def make_report():
    data = request.get_json(silent=True) or {}

    def number(name):
        value = data.get(name)
        if value is None or value == "":
            return None
        if isinstance(value, bool) or not str(value).strip().isdigit():
            raise ValueError(f"'{name}' should be a number")
        return int(value)

    try:
        assignment_id = number("assignment_id")
        user_id = number("user_id")
        result_id = number("result_id")
    except ValueError as e:
        return _error(str(e), 400)
    if assignment_id is None:
        return _error("'assignment_id' is required", 400)

    pledge = data.get("pledge")
    pledge = pledge.strip() if isinstance(pledge, str) else ""
    if len(pledge) > pledges.MAX_LENGTH:
        return jsonify({"error": f"The pledge is too long (at most {pledges.MAX_LENGTH} characters).",
                        "code": "invalid", "field": "pledge"}), 400

    # Remember (or stop remembering) the pledge as asked, also when the report fails, so it is not lost
    try:
        if data.get("remember_pledge") and pledge:
            pledges.remember(assignment_id, pledge, _course_of(assignment_id))
        elif not data.get("remember_pledge"):
            pledges.forget_assignment(assignment_id)
    except Exception as e:
        logger.warning(f"Could not update the remembered pledge of assignment {assignment_id}: {e}")

    api_key = str(data.get("api_key") or "").strip() or _report_api_key(assignment_id)
    if not api_key:
        return jsonify({"error": "Enter your Ans API key, so the student's name and number can be looked up.",
                        "code": "need_key", "field": "api_key"}), 400

    try:
        pdf, filename, student = report.generate(assignment_id, user_id, result_id, pledge or None, api_key)
    except report.ReportError as e:
        return jsonify(e.to_json()), e.status
    except Exception as e:
        logger.exception(e)
        return _error(f"Could not make the report: {e}", 500)

    ascii_name = filename.encode("ascii", "replace").decode("ascii").replace("?", "_")
    response = Response(pdf, mimetype="application/pdf")
    response.headers["Content-Disposition"] = (f'attachment; filename="{ascii_name}"; '
                                               f"filename*=UTF-8''{quote(filename)}")
    response.headers["Cache-Control"] = "no-store"
    if student.problem:
        # header values must be ASCII (latin-1): the messages are plain English
        response.headers["X-Report-Warning"] = student.problem.encode("ascii", "replace").decode("ascii")
    return response
