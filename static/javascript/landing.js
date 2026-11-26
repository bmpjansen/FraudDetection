// Landing page: the loaded assignments, grouped by course (data from GET /api/assignments).

(function () {
    "use strict";

    const EXPANDED_KEY = "fraudDetection.expanded";

    const list = document.getElementById("assignment-list");
    const deleteDialog = document.getElementById("delete-dialog");
    const deleteName = document.getElementById("delete-name");
    const deleteError = document.getElementById("delete-error");
    const deleteConfirm = document.getElementById("delete-confirm");
    const addDialog = document.getElementById("add-dialog");
    const flagsDialog = document.getElementById("flags-dialog");
    const flagsScopeName = document.getElementById("fd-scope-name");
    const flagsOpenAll = document.getElementById("fd-open-all");
    const flagsStatus = document.getElementById("fd-status");
    const flagsList = document.getElementById("fd-list");

    let pendingDelete = null; // assignment waiting for confirmation
    let flagsRequest = 0;     // number of the latest flag overview request (older answers are ignored)
    let flagsShown = null;    // {students, expected}: what the flag overview pop-up shows

    // ---------------------------------------------------------------- remembered open/closed state

    function loadExpanded() {
        try {
            return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) || "[]"));
        } catch (e) {
            return new Set();
        }
    }

    const expanded = loadExpanded();

    function saveExpanded() {
        try {
            localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]));
        } catch (e) {
            // not important: the tree just opens collapsed next time
        }
    }

    // ---------------------------------------------------------------- small DOM helpers

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function svg(markup) {
        const wrapper = document.createElement("span");
        wrapper.innerHTML = markup; // only used for the fixed icons below, never for data
        return wrapper.firstElementChild;
    }

    const FLAG_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 21V4h11l-1.5 4L16 12H5" ' +
        'fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/></svg>';
    const BIN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v6M14 11v6" ' +
        'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>';
    const PERSON_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5c.8-3.6 3.8-5.5 7.5-5.5s6.7 1.9 7.5 5.5" ' +
        'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>';
    const WARNING_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5L2.5 20h19L12 3.5zM12 10v4.5M12 17.2v.3" ' +
        'fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>';
    const EXTERNAL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" ' +
        'fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>';

    function answersUrl(assignmentId, exerciseId, questionId) {
        const params = new URLSearchParams({assignment: assignmentId});
        if (exerciseId !== undefined) params.set("exercise", exerciseId);
        if (questionId !== undefined) params.set("question", questionId);
        return "/answers?" + params.toString();
    }

    function viewAnswersLink(url, size, label) {
        const link = el("a", "pill-button chevron-after " + size, "View answers");
        link.href = url;
        link.setAttribute("aria-label", "View answers of " + label);
        return link;
    }

    // Number of flagged answers in a scope; a click shows the flagged students. Nothing when there are none.
    function flagBadge(count, size, scope) {
        if (!count) return null;
        const badge = el("button", "flag-badge chevron-after " + size);
        badge.type = "button";
        badge.title = count + (count === 1 ? " flagged answer" : " flagged answers") + ": show the flagged students";
        badge.setAttribute("aria-label", badge.title + " of " + scope.label);
        badge.append(svg(FLAG_ICON), document.createTextNode(String(count)));
        badge.addEventListener("click", function () { showFlags(scope, count); });
        return badge;
    }

    function toggleButton(key, label, small, onChange) {
        const button = el("button", "toggle" + (small ? " small" : ""));
        button.type = "button";
        button.setAttribute("aria-label", "Show or hide the parts of " + label);
        button.setAttribute("aria-expanded", String(expanded.has(key)));
        button.addEventListener("click", function () {
            const open = button.getAttribute("aria-expanded") !== "true";
            button.setAttribute("aria-expanded", String(open));
            if (open) expanded.add(key); else expanded.delete(key);
            saveExpanded();
            onChange(open);
        });
        return button;
    }

    // Ans stores a question's position ("a", "b", "3") as its name; show it as "Question a".
    function questionLabel(name) {
        return /^[\p{L}\p{N}]{1,3}$/u.test(name) ? "Question " + name : name;
    }

    function courseLabel(course) {
        const parts = [course.code, course.name].filter(Boolean);
        if (parts.length === 0) return course.year ? "Course " + course.year : "Unknown course";
        if (!course.name && course.year) parts.push(course.year);
        return parts.join(" ");
    }

    function formatDate(iso) {
        const date = new Date(iso);
        if (isNaN(date)) return null;
        return date.toLocaleString(undefined, {day: "numeric", month: "short", year: "numeric",
            hour: "2-digit", minute: "2-digit"});
    }

    // ---------------------------------------------------------------- rendering

    function renderQuestion(assignment, exercise, question) {
        const item = el("li");
        const row = el("div", "tree-row");
        const label = questionLabel(question.name);
        row.append(el("span", "tree-name", label),
            viewAnswersLink(answersUrl(assignment.id, exercise.id, question.id), "small", label));
        const badge = flagBadge(question.n_flags, "small", {
            assignment: assignment.id, exercise: exercise.id, question: question.id,
            label: assignment.name + " › " + exercise.name + " › " + label,
        });
        if (badge) row.append(badge);
        item.append(row);
        return item;
    }

    function renderExercise(assignment, exercise) {
        const item = el("li");
        const row = el("div", "tree-row");
        const key = "e:" + assignment.id + "/" + exercise.id;
        // An exercise with a single question has nothing to expand: its "View answers" covers it.
        const hasChildren = exercise.questions.length > 1;

        const label = el("span", "tree-label");
        let children = null;
        if (hasChildren) {
            item.classList.add("has-children");
            children = el("ul");
            children.hidden = !expanded.has(key);
            exercise.questions.forEach(function (q) { children.append(renderQuestion(assignment, exercise, q)); });
            label.append(toggleButton(key, exercise.name, true, function (open) { children.hidden = !open; }));
        }
        label.append(el("span", "tree-name", exercise.name));

        row.append(label,
            viewAnswersLink(answersUrl(assignment.id, exercise.id), "small", exercise.name));
        const badge = flagBadge(exercise.n_flags, "small", {
            assignment: assignment.id, exercise: exercise.id,
            label: assignment.name + " › " + exercise.name,
        });
        if (badge) row.append(badge);

        item.append(row);
        if (children) item.append(children);
        return item;
    }

    function renderAssignment(assignment) {
        const key = "a:" + assignment.id;
        const card = el("section", "card assignment");
        card.dataset.assignmentId = assignment.id;

        const header = el("div", "assignment-header");
        const tree = el("ul", "tree");
        tree.hidden = !expanded.has(key);
        card.classList.toggle("open", !tree.hidden);
        assignment.exercises.forEach(function (e) { tree.append(renderExercise(assignment, e)); });

        const name = el("h3", "assignment-name", assignment.name);
        const added = formatDate(assignment.added_at);
        name.title = [
            added && ((assignment.added_at_estimated ? "Retrieved around " : "Added ") + added),
            assignment.n_answers + (assignment.n_answers === 1 ? " answer" : " answers"),
            "Ans id " + assignment.id,
        ].filter(Boolean).join(" · ");

        const actions = el("div", "assignment-actions");
        const badge = flagBadge(assignment.n_flags, "large", {assignment: assignment.id, label: assignment.name});
        if (badge) actions.append(badge);

        const bin = el("button", "icon-button delete-button");
        bin.type = "button";
        bin.title = "Delete this assignment";
        bin.setAttribute("aria-label", "Delete " + assignment.name);
        bin.append(svg(BIN_ICON));
        bin.addEventListener("click", function () { askDelete(assignment); });

        actions.append(bin, viewAnswersLink(answersUrl(assignment.id), "large", assignment.name));

        header.append(
            toggleButton(key, assignment.name, false, function (open) {
                tree.hidden = !open;
                card.classList.toggle("open", open);
            }),
            name,
            actions
        );

        card.append(header, tree);
        return card;
    }

    function render(data) {
        list.replaceChildren();
        const courses = (data && data.courses) || [];

        if (courses.length === 0) {
            list.append(el("p", "status-message",
                "No assignments loaded yet. Use the Add button to fetch one from Ans."));
            return;
        }

        courses.forEach(function (course) {
            const group = el("section", "course-group");
            group.append(el("h2", "course-title", courseLabel(course)));
            course.assignments.forEach(function (a) { group.append(renderAssignment(a)); });
            list.append(group);
        });
    }

    function showError(message) {
        list.replaceChildren();
        const p = el("p", "status-message error", message + " ");
        const retry = el("button", "pill-button small", "Try again");
        retry.type = "button";
        retry.addEventListener("click", load);
        p.append(retry);
        list.append(p);
    }

    async function load() {
        try {
            const response = await fetch("/api/assignments", {cache: "no-store"});
            const data = await response.json().catch(function () { return null; });
            if (!response.ok) throw new Error((data && data.error) || ("server answered " + response.status));
            render(data);
        } catch (e) {
            showError("Could not load the assignments (" + e.message + ").");
        }
    }

    // ---------------------------------------------------------------- deleting

    function askDelete(assignment) {
        pendingDelete = assignment;
        deleteName.textContent = assignment.name;
        deleteError.hidden = true;
        deleteConfirm.disabled = false;
        deleteConfirm.textContent = "Delete";
        deleteDialog.showModal();
    }

    deleteConfirm.addEventListener("click", async function () {
        if (!pendingDelete) return;
        const assignment = pendingDelete;
        deleteConfirm.disabled = true;
        deleteConfirm.textContent = "Deleting…";
        try {
            const response = await fetch("/api/assignments/" + encodeURIComponent(assignment.id), {method: "DELETE"});
            const data = await response.json().catch(function () { return null; });
            if (!response.ok) throw new Error((data && data.error) || ("server answered " + response.status));
            expanded.forEach(function (k) {
                if (k === "a:" + assignment.id || k.startsWith("e:" + assignment.id + "/")) expanded.delete(k);
            });
            saveExpanded();
            pendingDelete = null;
            deleteDialog.close();
            await load();
        } catch (e) {
            deleteError.textContent = "Could not delete it: " + e.message;
            deleteError.hidden = false;
            deleteConfirm.disabled = false;
            deleteConfirm.textContent = "Try again";
        }
    });

    deleteDialog.addEventListener("close", function () { pendingDelete = null; });

    // ---------------------------------------------------------------- flag overview

    function ansUrl(resultId) {
        return "https://ans.app/results/" + encodeURIComponent(resultId);
    }

    // kind: undefined (plain), "error" or "warning" (yellow box with a warning icon)
    function showFlagsStatus(message, kind) {
        flagsStatus.replaceChildren();
        if (kind === "warning") flagsStatus.append(svg(WARNING_ICON));
        flagsStatus.append(el("span", "", message || ""));
        flagsStatus.hidden = !message;
        flagsStatus.classList.toggle("error", kind === "error");
        flagsStatus.classList.toggle("warning", kind === "warning");
    }

    function renderFlaggedStudent(student) {
        const item = el("li", "fd-row");

        const who = el("span", "fd-user");
        who.append(svg(PERSON_ICON), el("span", "", student.user_id != null ? String(student.user_id) : "Unknown student"));

        let open;
        if (student.result_id != null) {
            open = el("a", "pill-button small fd-ans-button", "Open in ANS");
            open.href = ansUrl(student.result_id);
            open.target = "_blank";
            open.rel = "noopener";
        } else {
            open = el("button", "pill-button small fd-ans-button", "Open in ANS");
            open.type = "button";
            open.addEventListener("click", function () {
                alert("There is no Ans result id stored for this student, so it cannot be opened in Ans.");
            });
        }
        open.append(svg(EXTERNAL_ICON));

        const count = el("span", "fd-count");
        count.title = student.n_flags + (student.n_flags === 1 ? " flagged answer" : " flagged answers") + " here";
        count.append(document.createTextNode(String(student.n_flags)), svg(FLAG_ICON));

        item.append(who, open, count);
        return item;
    }

    async function showFlags(scope, expected) {
        const request = ++flagsRequest;
        flagsShown = null;
        flagsScopeName.textContent = scope.label;
        flagsList.replaceChildren();
        flagsOpenAll.disabled = true;
        showFlagsStatus("Loading flagged students…");
        if (!flagsDialog.open) flagsDialog.showModal();

        const params = new URLSearchParams({assignment: scope.assignment});
        if (scope.exercise !== undefined) params.set("exercise", scope.exercise);
        if (scope.question !== undefined) params.set("question", scope.question);

        try {
            const response = await fetch("/api/flags?" + params.toString(), {cache: "no-store"});
            const data = await response.json().catch(function () { return null; });
            if (!response.ok) throw new Error((data && data.error) || ("server answered " + response.status));
            if (request !== flagsRequest) return; // another badge was clicked meanwhile

            const students = data.students || [];
            flagsShown = {students: students, expected: expected, actual: data.n_flags};
            flagsList.replaceChildren(...students.map(renderFlaggedStudent));
            flagsOpenAll.disabled = !students.some(function (s) { return s.result_id != null; });
            showFlagsStatus(students.length ? null : "Nothing is flagged here anymore.");
        } catch (e) {
            if (request !== flagsRequest) return;
            showFlagsStatus("Could not load the flagged students (" + e.message + ").", "error");
        }
    }

    flagsOpenAll.addEventListener("click", function () {
        if (!flagsShown) return;
        const withId = flagsShown.students.filter(function (s) { return s.result_id != null; });
        const missing = flagsShown.students.length - withId.length;
        if (withId.length === 0) {
            alert("There is no Ans result id stored for these students, so they cannot be opened in Ans.");
            return;
        }
        if (withId.length > 10 && !confirm("This opens " + withId.length + " tabs in your browser. Continue?")) return;

        // A browser that blocks pop-ups lets only the first tab of a click through (window.open returns
        // null for the others) and switches to it. Once pop-ups are allowed, it opens the tabs it blocked.
        // So with several tabs, the first one is an empty throwaway tab that is closed right away:
        // when pop-ups are blocked, the browser then goes back to this page (where the warning is shown)
        // and has every Ans tab in its list of blocked tabs, so allowing pop-ups opens all of them.
        // Opened without "noopener", because with it window.open always returns null.
        const probe = withId.length > 1 ? window.open("", "_blank") : null;
        const tabs = withId.map(function (student) { return window.open(ansUrl(student.result_id), "_blank"); });
        if (probe) probe.close();
        const blocked = tabs.filter(function (tab) { return !tab; }).length;

        if (blocked > 0) {
            // Tabs that did open stay open: allowing pop-ups then opens just the missing ones.
            window.focus();
            showFlagsStatus("Your browser blocked " + (blocked === withId.length ? "the " : "") + blocked +
                (blocked === withId.length ? "" : " of the " + withId.length) + " tabs. Allow pop-ups for this " +
                "page (usually via an icon in the address bar) to open them.", "warning");
            return;
        }

        showFlagsStatus(missing > 0 ? missing + (missing === 1 ? " student has" : " students have") +
            " no Ans result id stored and could not be opened." : null);
    });

    document.getElementById("flags-dialog-close").addEventListener("click", function () { flagsDialog.close(); });
    // a click on the dark area around the pop-up closes it
    flagsDialog.addEventListener("click", function (event) {
        if (event.target !== flagsDialog) return;
        const box = flagsDialog.getBoundingClientRect();
        const inside = event.clientX >= box.left && event.clientX <= box.right &&
            event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) flagsDialog.close();
    });
    flagsDialog.addEventListener("close", function () {
        flagsRequest += 1; // ignore a request that is still running
        // Flags changed in another tab since the list was loaded: refresh the badges.
        if (flagsShown && flagsShown.actual !== flagsShown.expected) load();
        flagsShown = null;
    });

    // Coming back to this page with the browser's Back button can show a stored copy: refresh the badges.
    window.addEventListener("pageshow", function (event) {
        if (event.persisted) load();
    });

    // ---------------------------------------------------------------- add (placeholder)

    document.getElementById("add-button").addEventListener("click", function () { addDialog.showModal(); });

    load();
})();
