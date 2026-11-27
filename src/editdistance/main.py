import logging
import os
import pickle
import time
from pathlib import Path
from queue import Empty, Queue
from threading import Event, Thread, Lock

from flask_executor import Executor
from numpy import max

from .algorithms.edit_distance import compute_edit_distances, compute_edit_distances_batch, add_to_running_jobs


# author: Valentijn van den Berg


def _run_and_report(on_job_done, func, *args):
    try:
        func(*args)
    finally:
        try:
            on_job_done()
        except Exception as e:
            logging.getLogger().warning(f"Reporting a finished edit distance job failed: {e}")


def start(executor: Executor, result_directory: Path, stop_event: Event, job_queue: Queue, logger_name: str,
          on_job_done=None):
    """
    Main computation loop

    :param executor: the executor to submit tasks to.
    :param result_directory: where to write the results.
    :param stop_event: event when no new items will be written to the queue.
    :param job_queue: queue to take items from.
    :param logger_name: the name of the logger to use.
    :param on_job_done: optional callable without arguments, called after each job has finished
                        (also when it failed), for progress reporting.
    :return:
    """
    if job_queue is None:
        raise ValueError("job_queue cannot be None")

    logger = logging.getLogger(logger_name)
    # global _n_running_jobs

    # Start the writing thread
    # global write_thread
    # if write_thread is None or not write_thread.is_alive():
    #     write_thread = Thread(target=writing_loop, args=(result_directory, write_queue, logger_name), daemon=True)
    #     write_thread.start()

    logger.info(f"Entering computation loop.")

    # Loop as long as the stop_event has not been set
    # or, if it has been set, finish all the remaining items in the queue
    while True:
        try:
            new_job = job_queue.get(block=False)
        except Empty:
            if stop_event.is_set():
                break

            time.sleep(1)
            continue

        # Check if this is a batch job or single file job
        if 'response_paths' in new_job:
            # Batch job for (assignment_id, result_id)
            logger.debug(f"Got batch job: assignment {new_job.get('assignment_id')}, result {new_job.get('result_id')}, {len(new_job['response_paths'])} responses")
            add_to_running_jobs(1)
            args = (compute_edit_distances_batch, 'improved', new_job['response_paths'][0]['base_path'],
                    new_job['response_paths'], result_directory)
        else:
            # Single file job
            logger.debug(f"Got new job: {new_job['rel_file_path']}")
            add_to_running_jobs(1)
            args = (compute_edit_distances, 'improved', new_job['base_path'], new_job['rel_file_path'], result_directory)

        if on_job_done is None:
            executor.submit(*args)
        else:
            executor.submit(_run_and_report, on_job_done, *args)


