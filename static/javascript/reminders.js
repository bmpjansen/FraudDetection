// Reminder to delete old student data (landing page). When the page opens it asks GET /api/reminders for
// the courses whose last assignment was added longer ago than set in the settings; if there are any, a
// pop-up lists them with their assignments (all selected). It can only be closed with its buttons:
//     Delete selected            deletes the selected assignments; the others are snoozed until the next start
//     Snooze once / 1 week / 1 month   no reminders for the listed assignments for that long
//     Change reminder settings   opens the settings; afterwards the list is checked again

(function () {
    "use strict";

    const dialog = document.getElementById("reminder-dialog");
    if (!dialog) return;

    const list = document.getElementById("reminder-list");
    const afterText = document.getElementById("reminder-after");
    const errorBox = document.getElementById("reminder-error");
    const deleteButton = document.getElementById("reminder-delete");
    const snoozeButton = document.getElementById("reminder-snooze");
    const snoozeMore = document.getElementById("reminder-snooze-more");
    const snoozeMenu = document.getElementById("reminder-snooze-menu");
    const settingsButton = document.getElementById("reminder-settings");

    let shown = [];                // the assignments in the pop-up: [{id, name, course}]
    let unselected = new Set();    // ids the user unticked (kept when the list is checked again)
    let busy = false;
    let closing = false;           // closed by one of its own buttons (any other way it opens again)

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function showError(message) {
        errorBox.textContent = message || "";
        errorBox.hidden = !message;
    }

    async function request(url, options) {
        const response = await fetch(url, Object.assign({cache: "no-store"}, options || {}));
        const data = await response.json().catch(function () { return null; });
        if (!response.ok) throw new Error((data && data.error) || ("the server answered " + response.status));
        return data;
    }

    // Ans gives the year a course starts in ("2025"): "25/26" (as on the landing page)
    function academicYear(year) {
        const m = String(year || "").trim().match(/^(\d{4})(?:\s*[-/]\s*\d{2,4})?$/);
        if (!m) return String(year || "").trim();
        const start = Number(m[1]);
        return String(start % 100).padStart(2, "0") + "/" + String((start + 1) % 100).padStart(2, "0");
    }

    function courseLabel(course) {
        const year = academicYear(course.year);
        const parts = [course.code, course.name].filter(Boolean);
        if (parts.length === 0) return year ? "Course " + year : "Unknown course";
        if (year && !(course.name || "").includes(year) && !(course.name || "").includes(String(course.year))) parts.push(year);
        return parts.join(" ");
    }

    function formatDate(iso) {
        const date = new Date(iso);
        return isNaN(date) ? "" : date.toLocaleDateString(undefined, {day: "numeric", month: "short", year: "numeric"});
    }

    function selectedIds() {
        return shown.map(function (a) { return a.id; }).filter(function (id) { return !unselected.has(id); });
    }

    function updateButtons() {
        const n = selectedIds().length;
        deleteButton.disabled = busy || n === 0;
        snoozeButton.disabled = busy;
        snoozeMore.disabled = busy;
        settingsButton.disabled = busy;
        // the course boxes: ticked, unticked, or a dash when some of its assignments are ticked
        list.querySelectorAll(".rm-course").forEach(function (course) {
            const boxes = Array.from(course.querySelectorAll(".rm-assignment input"));
            const ticked = boxes.filter(function (b) { return b.checked; }).length;
            const box = course.querySelector(".rm-course-box");
            box.checked = ticked === boxes.length;
            box.indeterminate = ticked > 0 && ticked < boxes.length;
        });
    }

    function render(data) {
        afterText.textContent = data.reminder_after_label;
        list.replaceChildren();
        shown = [];
        const courses = window.appSortCourses ? window.appSortCourses(data.courses) : data.courses;
        courses.forEach(function (course) {
            const group = el("div", "rm-course");
            const head = el("label", "rm-course-head");
            const courseBox = el("input", "rm-course-box");
            courseBox.type = "checkbox";
            head.append(courseBox, el("span", "rm-course-name", courseLabel(course)));

            const items = el("ul", "rm-assignments");
            course.assignments.forEach(function (assignment) {
                shown.push({id: assignment.id, name: assignment.name});
                const item = el("li", "rm-assignment");
                const label = el("label");
                const box = el("input");
                box.type = "checkbox";
                box.value = String(assignment.id);
                box.checked = !unselected.has(assignment.id);
                box.addEventListener("change", function () {
                    if (box.checked) unselected.delete(assignment.id); else unselected.add(assignment.id);
                    updateButtons();
                });
                const name = el("span", "rm-assignment-name", assignment.name);
                const added = formatDate(assignment.added_at);
                label.append(box, name);
                if (added) label.append(el("span", "rm-added", "added " + added));
                item.append(label);
                items.append(item);
            });

            // the course box (un)ticks all its assignments
            courseBox.addEventListener("change", function () {
                items.querySelectorAll("input").forEach(function (box) {
                    box.checked = courseBox.checked;
                    const id = Number(box.value);
                    if (courseBox.checked) unselected.delete(id); else unselected.add(id);
                });
                updateButtons();
            });

            group.append(head, items);
            list.append(group);
        });
        // forget unticked assignments that are no longer listed
        const ids = new Set(shown.map(function (a) { return a.id; }));
        unselected.forEach(function (id) { if (!ids.has(id)) unselected.delete(id); });
        updateButtons();
    }

    function close() {
        closeMenu();
        closing = true;   // reset by the "close" event, which comes a moment later
        dialog.close();
    }

    // Asks which reminders are due; shows, updates or closes the pop-up
    async function check() {
        let data;
        try {
            data = await request("/api/reminders");
        } catch (e) {
            if (dialog.open) showError("Could not check the reminders again (" + e.message + ").");
            return;   // not important enough to bother the user with when the page opens
        }
        if (!data.courses || data.courses.length === 0) {
            if (dialog.open) close();
            return;
        }
        render(data);
        showError(null);
        if (!dialog.open) {
            dialog.showModal();
            // not on a button, so a stray Enter does not delete or snooze anything
            const first = list.querySelector("input");
            if (first) first.focus();
        }
    }

    async function snooze(ids, duration) {
        await request("/api/reminders/snooze", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({assignments: ids, duration: duration}),
        });
    }

    async function snoozeShown(duration) {
        if (busy) return;
        busy = true;
        closeMenu();
        updateButtons();
        try {
            await snooze(shown.map(function (a) { return a.id; }), duration);
            close();
        } catch (e) {
            showError("Could not snooze the reminder (" + e.message + ").");
        } finally {
            busy = false;
            updateButtons();
        }
    }

    deleteButton.addEventListener("click", async function () {
        const ids = selectedIds();
        if (busy || ids.length === 0) return;
        busy = true;
        updateButtons();
        deleteButton.textContent = "Deleting…";
        showError(null);
        const deleted = [];
        const failed = [];
        for (const id of ids) {
            try {
                await request("/api/assignments/" + encodeURIComponent(id), {method: "DELETE"});
                deleted.push(id);
            } catch (e) {
                const assignment = shown.find(function (a) { return a.id === id; });
                failed.push((assignment ? assignment.name : id) + ": " + e.message);
            }
        }
        if (deleted.length) document.dispatchEvent(new CustomEvent("assignmentschange", {detail: {deleted: deleted}}));
        deleteButton.textContent = "Delete selected";
        busy = false;

        if (failed.length) {
            await check();
            showError("Could not delete " + failed.join("; "));
            updateButtons();
            return;
        }
        // the assignments that were not selected: not again until the program is started again
        const kept = shown.map(function (a) { return a.id; }).filter(function (id) { return !deleted.includes(id); });
        try {
            if (kept.length) await snooze(kept, "session");
            close();
        } catch (e) {
            await check();
            showError("Could not snooze the other assignments (" + e.message + ").");
        }
        updateButtons();
    });

    snoozeButton.addEventListener("click", function () { snoozeShown("session"); });

    // ---------------------------------------------------------------- the menu of the snooze button

    function openMenu() {
        snoozeMenu.hidden = false;
        snoozeMore.setAttribute("aria-expanded", "true");
        snoozeMenu.querySelector(".split-menu-item").focus();
    }

    function closeMenu() {
        if (snoozeMenu.hidden) return;
        snoozeMenu.hidden = true;
        snoozeMore.setAttribute("aria-expanded", "false");
    }

    snoozeMore.addEventListener("click", function () {
        if (snoozeMenu.hidden) openMenu(); else closeMenu();
    });
    snoozeMenu.querySelectorAll(".split-menu-item").forEach(function (item) {
        item.addEventListener("click", function () { snoozeShown(item.dataset.duration); });
    });
    snoozeMenu.addEventListener("keydown", function (event) {
        const items = Array.from(snoozeMenu.querySelectorAll(".split-menu-item"));
        const i = items.indexOf(document.activeElement);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            items[(i + step + items.length) % items.length].focus();
        }
    });
    document.addEventListener("click", function (event) {
        if (!snoozeMenu.hidden && !snoozeMenu.contains(event.target) && !snoozeMore.contains(event.target)) closeMenu();
    });

    // ---------------------------------------------------------------- settings

    settingsButton.addEventListener("click", async function () {
        if (busy || !window.appSettings) return;
        closeMenu();
        await window.appSettings.open({highlight: "reminder"});
        await check();
        if (dialog.open) settingsButton.focus();
    });

    // ---------------------------------------------------------------- only its buttons close it

    dialog.addEventListener("cancel", function (event) {
        event.preventDefault();   // Esc closes the snooze menu, not the pop-up
        const menuOpen = !snoozeMenu.hidden;
        closeMenu();
        if (menuOpen) snoozeMore.focus();
    });
    dialog.addEventListener("close", function () {
        if (closing) {
            closing = false;
            shown = [];
            return;
        }
        // a browser may still close it with Esc (e.g. Esc pressed twice): show it again
        if (shown.length) dialog.showModal();
    });

    check();
})();
