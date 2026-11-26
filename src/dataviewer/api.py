"""
Stateless JSON API for the new frontend.

Every request carries everything it needs (ids, HTML mode), so tabs, refreshes and links are
independent of each other. The old endpoints in routes.py keep working for the current UI.

    GET /api/assignments
        Assignment tree grouped by course, newest first.

    GET /api/answers?assignment=<id>[&exercise=<id>[&question=<id>]]
        All answers in that scope (one per student per question), sorted by largest edit.

    GET /api/answers/<assignment>/<exercise>/<question>/<response>?html=Strip|Keep|Show
        One answer with all its snapshots.

    DELETE /api/assignments/<assignment>
        Remove an assignment's responses and edit distances from disk.
"""
import logging

from flask import Blueprint, jsonify, request

from src.dataviewer import responses, store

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


@api_routes.route("/api/assignments", methods=["GET"])
def assignments():
    try:
        return jsonify(store.get_assignment_tree()), 200
    except Exception as e:
        logger.exception(e)
        return _error(str(e), 500)


@api_routes.route("/api/answers", methods=["GET"])
def answers():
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
        return jsonify({
            "scope": scope,
            "answers": store.get_answers(assignment_id, exercise_id, question_id),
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
    try:
        out = store.delete_assignment(assignment_id)
    except KeyError as e:
        return _error(e.args[0], 404)
    except Exception as e:
        logger.exception(e)
        return _error(f"Could not delete assignment {assignment_id}: {e}", 500)

    # The old viewer keeps its own copy of the tree; rebuild it so it no longer points at deleted files.
    try:
        responses.reinit()
    except Exception as e:
        logger.warning(f"Could not refresh the old viewer after deleting assignment {assignment_id}: {e}")

    return jsonify(out), 200
