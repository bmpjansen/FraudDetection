from pathlib import Path

from flask_executor import Executor

from . import routes, responses, store, flags, retrieval, ans_keys, settings, pledges


def init(response_dir: Path, results_dir: Path, user_dir: Path, ex: Executor):
    responses.init(response_dir, results_dir, user_dir, ex)
    store.init(response_dir, results_dir)
    flags.init(user_dir)
    ans_keys.init(user_dir)
    settings.init(user_dir)
    pledges.init(user_dir)
    ans_keys.forget_all_unless_remembered()
    retrieval.init(response_dir, results_dir, ex)
