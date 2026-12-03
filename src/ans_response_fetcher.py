import pickle
from pathlib import Path
from queue import Queue
from threading import Event
from typing import List, Tuple

import requests
import os
import time
import logging

from src.dataviewer.store import write_meta, now_iso

logger = logging.getLogger()


def unpack_ids(ids: list[int]) -> tuple[int, int | None, int | None, int | None]:
    """
    Returns a shallow copy of ids with exactly four elements.
    If ids contains less than four elements then the remaining space is filled with Nones.
    """
    if len(ids) < 1 or len(ids) > 4:
        raise ValueError(
            f"the length of the ids list is outside the allowed range [1,4]. It was {len(ids)}.")

    out = [None, None, None, None]
    for i in range(0, len(ids)):
        out[i] = ids[i]
    return out


def get_error_path(ids: list | tuple):
    """
    Construct the id path the error occurred at
    """
    assignment_id, result_id, submission_id, response_id = unpack_ids(ids)

    path = str(assignment_id)
    if result_id is not None:
        path += f" -> {result_id}"

    if submission_id is not None:
        path += f" -> {submission_id}"

    if response_id is not None:
        path += f" -> {response_id}"

    return path


def print_http_error_message(e: requests.HTTPError | requests.exceptions.HTTPError, url: str, ids: list | tuple):
    """
    Print an error message to the terminal when a HTTP error was raised
    """
    path = get_error_path(ids)

    try:
        msg = e.response.json()['error']
        extra = ""
    except:
        msg = "For some reason (see below)."
        try:
            extra = e.response.json() + '\n'
        except:
            extra = "reason unknown."

    logger.error(f"HTTP Error: {e.response.status_code} -> {msg}.\n"
                 f"    while fetching '{url}'.\n"
                 f"    The path was: '{path}'.\n"
                 f"    The ids were: '{ids}'.\n"
                 f"    {extra}")

    return path


def print_other_error_message(e: Exception, url: str, ids: list | tuple):
    """
    Print an error message to the terminal when some Exception was raised
    """
    path = get_error_path(ids)
    logger.error(f"\n[ERROR] Exception was raised while fetching {url}.\n"
                 f"    {e.with_traceback(None)}\n"
                 f"    The path was: '{path}'.")

    return path


class AnsResponseFetcher:
    """
    AnsResponseFetcher is used to fetch Responses from ANS.
    The ANS api can be found at https://ans.app/api/docs/index.html.
    """

    def __init__(self, api_key: str, delay: float = 0.2, limit: int = 20):
        """
        Constructor.
        :param api_key: your API key for the ANS api
        :param delay: the delay in seconds between each request
        :param limit: the page limit used by the ANS api
        """
        self.last_request_time = 0
        self.LIMIT = limit
        self.DELAY = delay
        self.prefices = ["assignment", "results", "submissions", "response"]
        self.request_header = {
            'Authorization': f"Bearer {api_key}"
        }
        self._response_cache = {}
        # Optional, set by the caller (see src/dataviewer/retrieval.py):
        #   control.checkpoint()  called before every request; blocks while paused, raises to stop
        #   tracker               remembers which students were fetched completely, to resume later
        self.control = None
        self.tracker = None
        # answers whose history Ans returned empty (not counted as failed requests)
        self.n_empty_histories = 0
        # Categories that indicate open-ended questions we want to analyze
        # These can be found at https://ans.app/api/docs/v2/swagger.yaml (ctrl+f "description: An open question" to jump to the relevant section)
        self.OPEN_QUESTION_CATEGORIES = {"open", "code"}

    def _cached_get(self, url: str) -> tuple[dict | list | None, dict]:
        """
        Performs a GET request with in-memory caching and rate-limit handling.
        Returns a tuple of (json_data, headers).
        """
        if url in self._response_cache:
            return self._response_cache[url]

        self._wait_if_required()
        response = requests.get(url, headers=self.request_header)
        self.last_request_time = time.time()

        if response.status_code == 429:
            logger.warning(f"Got back HTTP 429 for {url}; sleeping for 10 seconds...")
            time.sleep(10)
            return self._cached_get(url)

        response.raise_for_status()
        data = response.json()
        headers = response.headers  # Keep as CaseInsensitiveDict
        
        # Cache the result
        self._response_cache[url] = (data, headers)
        return data, headers

    def fetch_unknown_names(self, response_dir: Path, base_url: str, assignment_ids: list[int] | None = None):
        """
        Fetch the names of assignments, exercises and questions that have no name.txt yet.

        :param assignment_ids: only look at these assignments (default: every assignment in response_dir)
        """

        logger.info("Retrieving names...")

        # assignment id -> name suffix, so the assignment and course are only fetched once per assignment
        year_suffixes: dict[int, str] = {}

        for file_path in response_dir.glob('./*/*/*'):
            if file_path.is_file():
                continue

            # Extract parts of the path
            as_id, ex_id, q_id = file_path.parts[-3:]
            if not (as_id.isdigit() and ex_id.isdigit() and q_id.isdigit()):
                continue
            if assignment_ids is not None and int(as_id) not in assignment_ids:
                continue
            as_id = int(as_id)
            ex_id = int(ex_id)
            q_id = int(q_id)

            filename = 'name.txt'

            assignmentyear = "[YEAR]"

            if as_id in year_suffixes:
                assignmentyear = year_suffixes[as_id]

            # Fetch the year in which the assignment was used, to append to the name
            # (only once per assignment)
            else:
                try:
                    self._wait_if_required()
                    assignment_info_url = f"{base_url}/assignments/{as_id}"
                    response = requests.get(
                        assignment_info_url, headers=self.request_header)
                    self.last_request_time = time.time()

                    # if we receive HTTP 429 (Too many requests), wait before retrying
                    if response.status_code == 429:
                        logger.warning(
                            "Got back HTTP 429; sleeping for 10 seconds...")
                        time.sleep(10)
                        return

                    elif response.status_code == 200:
                        resp_json = response.json()

                        self._wait_if_required()
                        course_id = resp_json['course_id']
                        course_info_url = f"{base_url}/courses/{course_id}"
                        courseresponse = requests.get(
                            course_info_url, headers=self.request_header)
                        self.last_request_time = time.time()

                        if courseresponse.status_code == 200:
                            cresp_json = courseresponse.json()

                            if str(cresp_json['course_code']) != "None":
                                assignmentyear = " (" + str(cresp_json['year']) + " " + str(
                                    cresp_json['course_code']) + ")"

                            else:
                                assignmentyear = " (" + \
                                    str(cresp_json['year']) + ")"

                            year_suffixes[as_id] = assignmentyear

                            # Store the assignment and course details for the frontend
                            try:
                                write_meta(response_dir / str(as_id),
                                           assignment_id=as_id,
                                           assignment_name=resp_json.get('name'),
                                           course_id=course_id,
                                           course_name=cresp_json.get('name'),
                                           course_code=cresp_json.get('course_code'),
                                           course_year=None if cresp_json.get('year') is None else str(cresp_json['year']))
                            except Exception as e:
                                logger.warning(f"Could not write meta.json for assignment {as_id}. Exception: {e}")

                        else:
                            logger.warn(
                                f"Unknown status code in second stage while retrieving year for course {course_id}. Code: {courseresponse.status_code}")

                    else:
                        logger.warn(
                            f"Unknown status code while retrieving year for assignment {as_id}. Code: {response.status_code}")

                except Exception as e:
                    logger.warn(
                        f"Exception while retrieving year for assignment {as_id}. Exception: {e}")

            def retrieve(url, filepath, key, uniqueID):
                try:
                    if not filepath.exists():
                        self._wait_if_required()
                        response = requests.get(
                            url, headers=self.request_header)
                        self.last_request_time = time.time()

                        # if we receive HTTP 429 (Too many requests), wait before retrying
                        if response.status_code == 429:
                            logger.warning(
                                "Got back HTTP 429; sleeping for 30 seconds...")
                            time.sleep(30)
                            return

                        if response.status_code == 200:
                            resp_json = response.json()
                            with open(filepath, 'w') as file:
                                # Write the name, append the ID of the relevant object to make them unique. This is necessary to parse the dropdowns unambiguously.
                                file.write(
                                    str(resp_json[key]) + assignmentyear + " [" + uniqueID + "]")

                except Exception as e:
                    logger.warn(
                        f"Exception while retrieve name for {filepath.parent.relative_to(response_dir)}. Exception: {e}")

            retrieve(url=f"{base_url}/assignments/{as_id}",
                     filepath=response_dir / str(as_id) / filename,
                     key='name', uniqueID=str(as_id))

            retrieve(url=f"{base_url}/exercises/{ex_id}",
                     filepath=response_dir /
                     str(as_id) / str(ex_id) / filename,
                     key='name', uniqueID=str(ex_id))

            retrieve(url=f"{base_url}/questions/{q_id}",
                     filepath=response_dir /
                     str(as_id) / str(ex_id) / str(q_id) / filename,
                     key='position', uniqueID=str(q_id))

        logger.info("Retrieved all names.")

    def _write(self, directory: Path, content: dict | list, ids: list, encoding: str = 'utf-8', should_append: bool = True) -> tuple[Path, Path]:
        """
        Write 'content' to a file located in 'directory'.

        :param directory: the directory the file is located in
        :param content: the content that will be written to file
        :param ids: the path of ids that let to this point (assignment, result, submission, response)
        :param encoding: the string encoding to use. Default = utf-8
        :param should_append: whether to append to existing content or overwrite. Default = True

        :return: the path of the written file
        """
        file_name = f"{ids[-1]}"

        os.makedirs(directory, exist_ok=True)
        pickle_full_path = directory / f"{file_name}.pickle"

        # Get the current content of the file if it exists and append the new content
        if should_append and pickle_full_path.exists():
            with open(pickle_full_path, 'rb') as file:
                previous: list | dict = pickle.load(file)

            if isinstance(previous, list) and isinstance(content, list):
                previous.extend(content)
                content = previous

            elif isinstance(previous, dict) and isinstance(content, dict):
                for key, value in content.items():
                    if key in previous:
                        previous[key] += value
                    else:
                        previous[key] = value

                content = previous

            else:
                raise ValueError(f"Mismatched or unexpected types of previous ({type(previous)}) "
                                 f"and new content ({type(content)}) while writing output."
                                 f"Make sure both have the same type and are of type dict or type list.")

        # write to the pickle file
        with open(pickle_full_path, 'wb') as file:
            pickle.dump(content, file, protocol=pickle.HIGHEST_PROTOCOL)

        base_path = directory.parent.parent.parent
        return base_path, pickle_full_path.relative_to(base_path)

    def _wait_if_required(self):
        """
        Sleep til 'self.DELAY' time has passed since 'self.last_request_time'.
        Called before every request, so this is also where a paused retrieval waits (see self.control).
        """
        if self.control is not None:
            self.control.checkpoint()
        time_diff = time.time() - self.last_request_time
        if time_diff < self.DELAY:
            time_to_sleep = self.DELAY - time_diff
            logger.debug(f"Sleeping for {time_to_sleep} seconds...")
            time.sleep(time_to_sleep)

    def _get_relevant_questions(self, base_url: str, assignment_id: int) -> dict[int, str | None] | None:
        """
        Fetch all exercises and questions for an assignment and return a mapping of IDs to predefined answers.

        :param base_url: the base URL of the API
        :param assignment_id: the ID of the assignment to fetch questions for
        :return: A dictionary mapping question IDs to their predefined_answer string (or None),
                 or None when the questions could not be fetched
        """
        interesting_questions = {}
        logger.info(
            f"Pre-fetching question metadata for assignment {assignment_id}...")

        try:
            # List all exercises for the assignment
            exercises_url = f"{base_url}/assignments/{assignment_id}/exercises"
            exercises, _ = self._cached_get(exercises_url)

            for exercise in exercises:
                exercise_id = exercise["id"]

                # List all questions for each exercise
                cur_page = 1
                total_pages = 1
                while cur_page <= total_pages:
                    questions_url = f"{base_url}/exercises/{exercise_id}/questions?limit={self.LIMIT}&page={cur_page}"
                    questions, q_headers = self._cached_get(questions_url)

                    # Update pagination
                    total_pages = int(q_headers.get("Total-Pages", 1))

                    for q in questions:
                        category = q.get("category", "")
                        if category in self.OPEN_QUESTION_CATEGORIES:
                            interesting_questions[q["id"]] = q.get("predefined_answer")

                    cur_page += 1

            logger.info(
                f"Identified {len(interesting_questions)} open/code questions out of all exercises in assignment {assignment_id}.")

        except Exception as e:
            logger.error(
                f"Failed to pre-fetch question metadata for assignment {assignment_id}: {e}")
            # Without the questions every answer would be skipped: report it instead of fetching nothing
            return None

        return interesting_questions

    def _get_history_count(self, base_url: str, response_id: int) -> int | None:
        """
        Checks the number of history entries for a response (None when the request failed).
        """
        try:
            url = f"{base_url}/logs/responses/{response_id}"
            logs, _ = self._cached_get(url)

            return len(logs) if isinstance(logs, list) else 0
        except Exception as e:
            logger.warning(
                f"Failed to probe history for response {response_id}: {e}")
            return None

    def _filter_for_original(self, base_url: str, user_results: list[dict],
                             relevant_questions: dict[int, str | None]) -> tuple[int | None, bool]:
        """
        Identifies the original result among a list of results for the same student.

        In a peer-reviewed assignment Ans makes copies of a student's result (for the reviews); only the
        original has the snapshot history. The first result with a response of at least 3 history entries
        is taken as the original; if there is none, the one with the longest history (the first on a tie).

        :return: Tuple (result_id, certain). *certain* is False when a request failed and no result had a
                 history of at least 3 entries, so the chosen result may be a copy without history.
        """

        if not user_results:
            return None, True
        if len(user_results) == 1:
            return user_results[0]["id"], True

        max_count = -1
        best_id = user_results[0]["id"]
        certain = True

        for res in user_results:
            r_id = res["id"]
            current_res_max = 0
            try:
                # Fetch result details to get submissions
                url = f"{base_url}/results/{r_id}"
                res_detail, _ = self._cached_get(url)

                submissions = res_detail.get("submissions", [])
                for sub in submissions:
                    q_id = sub.get("question_id")
                    if q_id in relevant_questions:
                        sub_id = sub["id"]

                        # We need to fetch the submission details to get response IDs
                        sub_url = f"{base_url}/submissions/{sub_id}"
                        sub_resp_data, _ = self._cached_get(sub_url)

                        responses = sub_resp_data.get("responses", [])
                        for resp in responses:
                            count = self._get_history_count(
                                base_url, resp["id"])
                            if count is None:
                                certain = False
                                continue

                            logger.debug(f"History count for response {resp['id']} (question {q_id}): {count}")
                            if count > current_res_max:
                                current_res_max = count

                            # If we found any real history, this is the original out of the peer-review duplicates, so we can stop checking
                            if current_res_max >= 3:
                                break
                    if current_res_max >= 3:
                        break

                if current_res_max > max_count:
                    max_count = current_res_max
                    best_id = r_id

                # If this result is the original
                if max_count >= 3:
                    return r_id, True

            except Exception as e:
                certain = False
                logger.warning(f"Error filtering result {r_id}: {e}")

        logger.info(
            f"      Selected result {best_id} for student (max history steps: {max_count if max_count != -1 else 'unknown'})"
            f"{'' if certain else ', but a request failed, so it may be a copy'}.")
        return best_id, certain

    def _fetch_and_write(self, url: str, path: str | Path, header: dict, ids: list, has_pages: bool = False,
                         get_ids: bool = True, interested_in: str = None,
                         job_queue: Queue | None = None, should_queue: bool = False, should_write: bool = False,
                         stop_event: Event | None = None,
                         predefined_answer: str | None = None) \
            -> tuple[bool, list | dict | str, int, int, Path | None, Path | None]:
        """
        Send an HTTP(S) request to 'url' with 'header' and saves the result at 'path'

        :param url: the endpoint to fetch.
        :param path: the directory where the result will be written.
        :param header: the header to send with the request.
        :param ids: the ordered list of ids that lead to this point (assignment, result, submission, response).
        :param has_pages: whether this endpoint uses pagination.
        :param get_ids: whether a list of ids should be constructed and outputted from the received object.
        :param interested_in: used as a key before obtaining the list of ids to output.
        :param should_queue: whether to put the output in the job_queue
        :param should_write: whether to write the output to the file
        :param stop_event: the event to stop sending the request
        :param predefined_answer: optional predefined answer to insert as the first history state

        :return: Tuple (successful, data, exercise_id, question_id, base_path, rel_path), where
                 | *successful*: whether the fetching and writing was successful.
                 | *data*: list of ids or list/dict of full objects obtained from the fetched json.
                 | *exercise_id*: if the received object contained an exercise_id, it will be returned here. Otherwise, returns -1.
                 | *question_id*: if the received object contained a question_id, it will be returned here. Otherwise, returns -1.
                 | *base_path*: base path of written file (if written), None otherwise.
                 | *rel_path*: relative path of written file (if written), None otherwise.
        """
        if stop_event is not None and stop_event.is_set():
            return False, [], -1, -1, None, None

        try:
            nr_of_pages = 1000000
            cur_page = 1

            return_data = []

            current_exercise = -1
            current_question = -1
            base_path = None
            rel_path = None

            while cur_page <= nr_of_pages:

                # send request
                if has_pages:
                    full_url = f"{url}?limit={self.LIMIT}&page={cur_page}"
                else:
                    full_url = url
                
                resp_json, resp_headers = self._cached_get(full_url)

                # update total number of pages
                if has_pages:
                    nr_of_pages = int(resp_headers.get("Total-Pages", 1))
                else:
                    nr_of_pages = 1

                # check for odd responses
                if resp_json is None:
                    logger.warning(f"Got back a None with {url}.")
                    return False, [], -1, -1, None, None
                elif len(resp_json) <= 0:
                    logger.warning(
                        f"Got back an empty json object with {url}.")
                    return False, [], -1, -1, None, None

                # add result id to json
                if len(ids) > 2:
                    if isinstance(resp_json, list) and len(resp_json) > 0:
                        resp_json[0]["result_id"] = ids[1]

                # If we have a predefined answer and this is the first page of history logs, 
                # artificially insert it at the beginning (index 0).
                if "/logs/responses/" in url and predefined_answer is not None and cur_page == 1:
                    if isinstance(resp_json, list):
                        # Construct an artificial log entry
                        # We use the earliest timestamp from the real logs if available
                        ts = resp_json[0]["timestamp"] if resp_json else "2000-01-01T00:00:00.000Z"
                        artificial_entry = {
                            "timestamp": ts,
                            "changes": {"content": predefined_answer},
                            "is_artificial": True
                        }
                        resp_json.insert(0, artificial_entry)

                # extract the data that we are interested in
                if get_ids:
                    if interested_in is None:
                        if isinstance(resp_json, list):
                            return_data += [x["id"] for x in resp_json]
                        else:
                            return_data.append(resp_json.get("id"))
                    else:
                        return_data += resp_json[interested_in]
                else:
                    if isinstance(resp_json, list):
                        return_data += resp_json
                    else:
                        return_data.append(resp_json)

                # write to file
                if should_write or should_queue:
                    # Overwrite on the first page to avoid data duplication from previous runs
                    base_path, rel_path = self._write(path, resp_json, ids, should_append=(cur_page > 1))

                cur_page += 1

            if should_queue:
                if job_queue is None:
                    raise ValueError("Job queue is None.")

                job_queue.put({
                    'base_path': base_path,
                    'rel_file_path': rel_path
                })

                logger.info(f"Added {rel_path} to queue.")

        except (requests.HTTPError, requests.exceptions.HTTPError) as e:
            path = print_http_error_message(e, url, ids)
            return False, path, -1, -1, None, None
        except Exception as e:
            path = print_other_error_message(e, url, ids)
            return False, path, -1, -1, None, None

        return True, return_data, current_exercise, current_question, base_path, rel_path

    def _main_loops(self, base_url: str,
                    assignment_ids: list[int] | tuple[int],
                    job_queue: Queue,
                    stop_event: Event = None,
                    progress=None) -> tuple[int, list[str]]:
        """
        Get all responses that are part of an assignment in 'assignment_ids' from the api at 'base_url'

        :param base_url: the url of the api to query
        :param assignment_ids: list of assignment ids to get
        :param job_queue: the queue to put the responses on after they are retrieved
        :param stop_event: the event to stop getting responses
        :param progress: optional callable progress(event: str, **data), told about
                         "questions" (fetching question info), "results" (total=number of students),
                         "result_done" (one student fetched, also when it failed) and
                         "batch_queued" (one student's answers queued for the edit distances)

        :return: Tuple (nr_responses_retrieved, failed), where
                 | *nr_responses_retrieved*: the total of number of responses that were received successfully.
                 | *failed*: a list of strings containing information on the queries that failed.
        """
        nr_responses_retrieved = 0
        failed = []

        if stop_event is None:
            stop_event = Event()

        def report(event: str, **data):
            if progress is None:
                return
            try:
                progress(event, **data)
            except Exception as e:
                logger.warning(f"Progress report '{event}' failed: {e}")

        try:
            # Get the info from the api
            for assignment_id in assignment_ids:
                if stop_event.is_set():
                    break

                logger.info(
                    f"--- Starting retrieval of assignment {assignment_id} ---")

                # Remember when this assignment was first added (kept on re-fetch)
                try:
                    write_meta(self.base_response_path / str(assignment_id),
                               assignment_id=assignment_id, added_at=now_iso())
                except Exception as e:
                    logger.warning(f"Could not write meta.json for assignment {assignment_id}. Exception: {e}")

                # Pre-fetch relevant questions for this assignment
                report("questions", assignment_id=assignment_id)
                relevant_questions = self._get_relevant_questions(
                    base_url, assignment_id)
                if relevant_questions is None:
                    failed.append(f"{assignment_id} -> the questions of the assignment")
                    continue

                url = f"{base_url}/assignments/{assignment_id}/results"
                # Fetch full result objects to allow grouping by user_id
                was_successful, results, _, _, _, _ = self._fetch_and_write(url, self.assignment_path, self.request_header,
                                                                            [assignment_id], has_pages=True, get_ids=False)

                if not was_successful:
                    failed.append(results)
                    continue
                logger.info(f"Retrieved assignment {assignment_id}.")

                # Group results by student, to detect peer-review duplicates. Results without a user id
                # are never grouped together: each of them is a student of its own.
                results_by_user: dict[str, list[dict]] = {}
                for res in results:
                    u_id = res.get("user_id")
                    student_key = f"user {u_id}" if u_id is not None else f"result {res.get('id')}"
                    results_by_user.setdefault(student_key, []).append(res)

                n_copies = sum(len(user_results) - 1 for user_results in results_by_user.values())
                logger.info(f"Assignment {assignment_id} has {len(results_by_user)} students"
                            f"{f' and {n_copies} copies of their results (peer review)' if n_copies else ''}.")
                # Report the number of students right away. In a peer-reviewed assignment finding each
                # student's original result takes several requests per student; doing that per student
                # (below) instead of for all students up front keeps the progress moving.
                report("results", assignment_id=assignment_id, total=len(results_by_user))

                for student_key, user_results in results_by_user.items():
                    if stop_event.is_set():
                        break
                    try:
                        nr_responses_retrieved += self._fetch_student(base_url, assignment_id, student_key,
                                                                      user_results, relevant_questions,
                                                                      job_queue, failed, stop_event, report)
                    finally:
                        # This student's answers are on disk now: do not keep the requests in memory
                        self._response_cache.clear()
                    report("result_done", assignment_id=assignment_id)

                logger.info(f"--- Finished assignment {assignment_id} ---")
        except KeyboardInterrupt:
            logger.info("Interrupted!")

        return nr_responses_retrieved, failed

    def _fetch_student(self, base_url: str, assignment_id: int, student_key: str, user_results: list[dict],
                       relevant_questions: dict[int, str | None], job_queue: Queue | None, failed: list,
                       stop_event: Event, report) -> int:
        """
        Fetch the answers of one student (all their open questions) and queue them for the edit distances.

        :param student_key: "user <user id>" (or "result <result id>" for a result without a user id)
        :param user_results: the student's results; more than one in a peer-reviewed assignment
        :return: the number of responses retrieved
        """
        tracker = self.tracker

        # Which of the student's results is the original (the same one as in an earlier attempt, if any)
        result_id = None
        certain = True
        if tracker is not None:
            known = tracker.selected(student_key)
            if known is not None and any(r.get("id") == known for r in user_results):
                result_id = known
        if result_id is None:
            if len(user_results) > 1:
                logger.info(f"Student {student_key} has {len(user_results)} results. Filtering for original work...")
            result_id, certain = self._filter_for_original(base_url, user_results, relevant_questions)
            if result_id is None:
                return 0
            if not certain:
                failed.append(f"{assignment_id} -> could not tell which result of {student_key} is the original "
                              f"(a request failed); used result {result_id}")
            elif tracker is not None:
                tracker.select(student_key, result_id)

        # Fetched completely in an earlier attempt: only hand the answers to the edit distance computation
        # again (which skips them when their edit distances are on disk already).
        if tracker is not None and certain:
            paths = tracker.fetched(result_id)
            if paths is not None:
                if paths and job_queue is not None:
                    job_queue.put({
                        'assignment_id': assignment_id,
                        'result_id': result_id,
                        'response_paths': paths
                    })
                    report("batch_queued", assignment_id=assignment_id, result_id=result_id)
                logger.info(f"   Result {result_id} was already fetched completely; not fetching it again.")
                return len(paths)

        # Whether every answer of this student was fetched (then the tracker remembers it)
        complete = certain
        nr_responses_retrieved = 0

        url = f"{base_url}/results/{result_id}"
        was_successful, submission_data, _, _, _, _ = self._fetch_and_write(url, self.result_path,
                                                                            self.request_header,
                                                                            [assignment_id,
                                                                             result_id],
                                                                            interested_in="submissions")

        if not was_successful:
            failed.append(submission_data)
            return 0
        logger.info(f"   Retrieved result {result_id}.")

        # Collect all response paths for this (assignment_id, result_id) pair
        result_response_paths = []

        for submission in submission_data:
            if stop_event.is_set():
                complete = False
                break

            submission_id = submission["id"]
            current_question = submission.get("question_id", -1)
            current_exercise = submission.get("exercise_id", -1)

            # Filter: only process open-ended and code questions using pre-fetched metadata
            if current_question != -1 and current_question not in relevant_questions:
                logger.info(
                    f"      Skipping submission {submission_id} - question {current_question} is not an open/code question.")
                continue

            url = f"{base_url}/submissions/{submission_id}"
            # responses will contain full response objects
            was_successful, responses, _, _, _, _ = (
                self._fetch_and_write(url,
                                      self.submission_path,
                                      self.request_header,
                                      [
                                          assignment_id,
                                          result_id,
                                          submission_id
                                      ],
                                      interested_in="responses")
            )
            response_path = self.base_response_path.joinpath(
                f"{assignment_id}/{current_exercise}/{current_question}")

            if not was_successful:
                failed.append(responses)
                complete = False
                continue
            logger.info(
                f"      Retrieved submission {submission_id}.")

            for response in responses:
                if stop_event.is_set():
                    complete = False
                    break

                response_id = response["id"]
                url = f"{base_url}/logs/responses/{response_id}"
                # Get the predefined answer for this question
                p_answer = relevant_questions.get(current_question)
                fetch_successful, resp_data, _, _, base_path, rel_path = self._fetch_and_write(url,
                                                                                               response_path,
                                                                                               self.request_header,
                                                                                               [assignment_id, result_id,
                                                                                                submission_id, response_id],
                                                                                               has_pages=False,
                                                                                               get_ids=False,
                                                                                               job_queue=None,  # Don't queue individually
                                                                                               should_queue=False,
                                                                                               should_write=True,
                                                                                               predefined_answer=p_answer)

                if not fetch_successful:
                    if resp_data == []:
                        # Ans has no snapshots of this answer (an empty history): nothing to show, and
                        # not a failed request. Fetching it again would give the same.
                        self.n_empty_histories += 1
                        logger.info(f"         Response {response_id} has no history in Ans; skipped.")
                        continue
                    failed.append(resp_data)
                    complete = False
                    continue
                # Store the path for batch processing
                if base_path is not None and rel_path is not None:
                    result_response_paths.append({
                        'base_path': base_path,
                        'rel_file_path': rel_path
                    })

                nr_responses_retrieved += 1
                logger.info(
                    f"         Retrieved response {response_id}.")

        # Queue all responses for this (assignment_id, result_id) as a batch
        if result_response_paths and job_queue is not None:
            job_queue.put({
                'assignment_id': assignment_id,
                'result_id': result_id,
                'response_paths': result_response_paths
            })
            logger.info(
                f"   Queued batch of {len(result_response_paths)} responses for assignment {assignment_id}, result {result_id}.")
            report("batch_queued", assignment_id=assignment_id, result_id=result_id)

        if complete and tracker is not None:
            tracker.mark_fetched(result_id, result_response_paths)

        return nr_responses_retrieved

    def _setup_output_dirs(self,
                           base_out_dir: Path | str,
                           paths: list[Path | str] | tuple[Path | str],
                           mkdirs: bool = True) -> None:
        """
        Sets the output directories in self and creates the directories if they do not exist.

        Parameters
        ------------
        base_out_dir : The root output directory. Default: './out'.
        paths : The relative paths, w.r.t base_out_dir, of the different types of outputs.
                Should be ordered as: [assignments, results, submissions, response].
                Default: ['./other/assignments', './other/results', './other/submissions', '.']
        """

        # set the base output dir
        if base_out_dir is None:
            base_out_dir = Path("./out").resolve()
        elif not isinstance(base_out_dir, Path):
            base_out_dir = Path(base_out_dir).resolve()

        # if no paths list is given, apply the default paths
        if paths is None:
            other_out_dir = base_out_dir.joinpath('other')
            self.assignment_path = other_out_dir.joinpath(
                'assignments').resolve()
            self.result_path = other_out_dir.joinpath('results').resolve()
            self.submission_path = other_out_dir.joinpath(
                'submissions').resolve()
            self.base_response_path = base_out_dir.resolve()

        # otherwise apply the given paths
        else:
            if len(paths) != 4:
                raise ValueError("'paths' list should have length 4. "
                                 "If you wish to use the default paths pass 'None' for the paths parameter.")

            self.assignment_path = base_out_dir.joinpath(paths[0]).resolve()
            self.result_path = base_out_dir.joinpath(paths[1]).resolve()
            self.submission_path = base_out_dir.joinpath(paths[2]).resolve()
            self.base_response_path = base_out_dir.joinpath(paths[3]).resolve()

        if mkdirs:
            # create the directories if they do not exist already
            os.makedirs(self.assignment_path, exist_ok=True)
            os.makedirs(self.result_path, exist_ok=True)
            os.makedirs(self.submission_path, exist_ok=True)
            os.makedirs(self.base_response_path, exist_ok=True)

            if not self.assignment_path.is_dir():
                raise ValueError(
                    f"assignment path is not pointing to a valid directory: {self.assignment_path}")

            if not self.result_path.is_dir():
                raise ValueError(
                    f"result path is not pointing to a valid directory: {self.result_path}")

            if not self.submission_path.is_dir():
                raise ValueError(
                    f"submission path is not pointing to a valid directory: {self.submission_path}")

            if not self.base_response_path.is_dir():
                raise ValueError(
                    f"response path is not pointing to a valid directory: {self.base_response_path}")

        logger.info('##################################################')
        logger.info("---- Output directories ----")
        logger.info(f"Assignments: {self.assignment_path}")
        logger.info(f"Results: {self.result_path}")
        logger.info(f"Submissions: {self.submission_path}")
        logger.info(f"Responses: {self.base_response_path}")
        logger.info('##################################################')

    def run(self,
            base_url: str = "https://ans.app/api/v2",
            assignment_ids: list[int] = None,
            base_dir: Path | str = None,
            base_out_dir: Path | str = "./out",
            paths: list[Path | str] | tuple[Path | str] = None,
            job_queue: Queue = None,
            progress=None,
            control=None,
            tracker=None) -> tuple[int, list]:
        """
        Query the 'base_url' endpoints for the all responses of the assignments in 'ids'

        :param base_url: base url of the endpoints to query
        :param assignment_ids: a list of assignment ids to query
        :param base_dir: base directory
        :param base_out_dir: The root output directory. Default: 'base_dir/out'.
        :param paths: The relative paths, w.r.t base_out_dir, of the different types of outputs.
                Should be ordered as: [assignments, results, submissions, responses].
                Default: ['./other/assignments', './other/results', './other/submissions', '.']
        :param job_queue: The job queue to use
        :param progress: optional progress callback, see _main_loops
        :param control: optional; control.checkpoint() is called before every request (pause / stop)
        :param tracker: optional; remembers which students were fetched completely, so that fetching
                        can resume where it stopped (see src/dataviewer/retrieval.py, _Progress)
        :return: (number of responses retrieved, list of failed requests)
        """
        if job_queue is None:
            raise ValueError("Job queue is None.")

        # resolve paths
        base_dir = Path(base_dir).resolve()
        base_out_dir = Path(base_out_dir)
        if not base_out_dir.is_absolute():
            base_out_dir = (base_dir / base_out_dir).resolve()

        nr_responses_retrieved, failed = 0, []
        self.control = control
        self.tracker = tracker
        try:
            # setup directories
            self._setup_output_dirs(base_out_dir, paths, False)

            # fetch the responses
            nr_responses_retrieved, failed = self._main_loops(base_url=base_url,
                                                              assignment_ids=assignment_ids,
                                                              job_queue=job_queue,
                                                              progress=progress)
        except Exception as e:
            logger.error(e.with_traceback(None))

        # print a summary to the terminal
        logger.info('')
        logger.info(
            f"Successfully retrieved {nr_responses_retrieved} responses.")
        logger.info(f"Failed {len(failed)} requests")
        for fail in failed:
            logger.info(f"    * {fail}")
        logger.info('')

        return nr_responses_retrieved, failed
