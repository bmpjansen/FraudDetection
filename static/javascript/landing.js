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

    let pendingDelete = null; // assignment waiting for confirmation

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

    // Flag counts are added to the API in a later step; until then nothing is shown.
    function flagBadge(count, size) {
        if (!count) return null;
        const badge = el("span", "flag-badge chevron-after " + size);
        badge.title = count + (count === 1 ? " flagged answer" : " flagged answers");
        badge.append(svg(FLAG_ICON), document.createTextNode(String(count)));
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
        const badge = flagBadge(question.n_flags, "small");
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
        const badge = flagBadge(exercise.n_flags, "small");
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
        const badge = flagBadge(assignment.n_flags, "large");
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

    // ---------------------------------------------------------------- add (placeholder)

    document.getElementById("add-button").addEventListener("click", function () { addDialog.showModal(); });

    load();
})();
