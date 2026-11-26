// Answer view: two snapshots of one student answer side by side.
// Data: GET /api/answers?assignment=&exercise=&question=   (scope + answers sorted by largest edit)
//       GET /api/answers/<a>/<e>/<q>/<r>?html=Strip|Keep|Show   (one answer with all its snapshots)
// Snapshot N is shown on the right, N-1 on the left. Snapshot 0 is empty, or the predefined answer.
// ↑/↓ and the arrows at the top right go through the student answers; the number between them
// opens a list of all student answers.
// The bar chart at the bottom has one bar per snapshot; clicking a bar or dragging the black line
// goes to that snapshot.
// "Flag possible fraud" flags the open student answer (PUT/DELETE /api/flags/<a>/<e>/<q>/<r>);
// flagged answers get a flag in the student list, and the other answers of a student with a
// flagged answer (in the same assignment, also outside the scope) say so at the top.

(function () {
    "use strict";

    const HTML_MODE_KEY = "fraudDetection.htmlMode";
    const HIGHLIGHT_KEY = "fraudDetection.highlight";
    const HTML_MODES = ["Strip", "Keep", "Show"];

    const $ = (id) => document.getElementById(id);
    const ui = {
        title: $("av-title"),
        scope: $("av-scope"),
        course: $("av-course"),
        largest: $("av-largest"),
        edit: $("av-edit"),
        max: $("av-max"),
        studentIndex: $("av-student-index"),
        studentCount: $("av-student-count"),
        studentPrev: $("av-student-prev"),
        studentNext: $("av-student-next"),
        studentDialog: $("student-dialog"),
        studentDialogClose: $("student-dialog-close"),
        studentList: $("student-list"),
        question: $("av-question"),
        gap: $("av-gap"),
        html: $("av-html"),
        highlight: $("av-highlight"),
        timeLeft: $("av-time-left"),
        timeRight: $("av-time-right"),
        paneLeft: $("av-pane-left"),
        paneRight: $("av-pane-right"),
        status: $("av-status"),
        jump: $("av-jump"),
        first: $("av-first"),
        prev: $("av-prev"),
        next: $("av-next"),
        last: $("av-last"),
        snapshot: $("av-snapshot"),
        snapshotCount: $("av-snapshot-count"),
        toAns: $("av-to-ans"),
        flag: $("av-flag"),
        flagLabel: $("av-flag-label"),
        otherFlagged: $("av-other-flagged"),
        chart: $("av-chart"),
        chartBars: $("av-chart-bars"),
        chartHandle: $("av-chart-handle"),
    };

    const state = {
        answers: [],         // answer summaries of the scope, sorted by largest edit
        answerIndex: 0,      // which of them is open
        targetIndex: 0,      // which of them is open or being loaded (for quick ↑/↓ presses)
        answer: null,        // the open answer (GET /api/answers/<a>/<e>/<q>/<r>)
        n: 1,                // snapshot shown on the right
        htmlMode: loadSetting(HTML_MODE_KEY, "Strip", HTML_MODES),
        highlight: loadSetting(HIGHLIGHT_KEY, "on", ["on", "off"]) === "on",
        requestId: 0,        // to ignore answers to outdated requests
        flags: [],           // all flags of the assignment, also outside the scope (see flags.py)
        flagBusy: false,     // a flag is being saved
    };

    // ---------------------------------------------------------------- settings remembered per browser

    function loadSetting(key, fallback, allowed) {
        try {
            const value = localStorage.getItem(key);
            return allowed.includes(value) ? value : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function saveSetting(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch (e) {
            // not important: the default is used next time
        }
    }

    // ---------------------------------------------------------------- keyboard shortcuts
    // Add a shortcut with  shortcuts.register("ArrowUp", "Previous student answer", handler).
    // Shortcuts are ignored while typing in an input field or a dropdown has focus,
    // and while a pop-up is open.

    const shortcuts = {
        _map: new Map(),
        register(key, description, handler) {
            this._map.set(key, {description, handler});
        },
        list() {
            return [...this._map].map(([key, s]) => ({key, description: s.description}));
        },
        handle(event) {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            if (document.querySelector("dialog[open]")) return;
            const target = event.target;
            if (target && (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName))) return;
            const shortcut = this._map.get(event.key);
            if (!shortcut) return;
            event.preventDefault();
            shortcut.handler(event);
        },
    };
    document.addEventListener("keydown", (event) => shortcuts.handle(event));

    // ---------------------------------------------------------------- formatting

    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const pad = (x) => String(x).padStart(2, "0");

    function parseTime(timestamp) {
        if (!timestamp) return null;
        const date = new Date(timestamp);
        return isNaN(date) ? null : date;
    }

    // "17 Oct, 2025, 21:11", in the computer's time zone
    function formatTime(date) {
        return `${date.getDate()} ${MONTHS[date.getMonth()]}, ${date.getFullYear()}, ` +
            `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    // "+30s", "+4m 10s", "+2h 5m", "+3d 4h"
    function formatGap(ms) {
        let s = Math.round(ms / 1000);
        const sign = s < 0 ? "−" : "+";
        s = Math.abs(s);
        const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60, sec = s % 60;
        if (d) return `${sign}${d}d${h ? ` ${h}h` : ""}`;
        if (h) return `${sign}${h}h${m ? ` ${m}m` : ""}`;
        if (m) return `${sign}${m}m${sec ? ` ${sec}s` : ""}`;
        return `${sign}${sec}s`;
    }

    function courseLabel(course) {
        if (!course) return "";
        if (course.name) return [course.code, course.name].filter(Boolean).join(" ");
        return [course.code, course.year].filter(Boolean).join(" ");
    }

    // ---------------------------------------------------------------- rendering one snapshot

    // Remove what could run code when rendering a student's HTML in "Keep" mode.
    function sanitizedFragment(htmlText) {
        const doc = new DOMParser().parseFromString(htmlText, "text/html");
        doc.querySelectorAll("script, iframe, object, embed, link, meta, base, form").forEach((n) => n.remove());
        doc.querySelectorAll("*").forEach((node) => {
            for (const attr of [...node.attributes]) {
                const name = attr.name.toLowerCase();
                const value = attr.value.trim().toLowerCase();
                if (name.startsWith("on") || ((name === "href" || name === "src") && value.startsWith("javascript:"))) {
                    node.removeAttribute(attr.name);
                }
            }
        });
        const fragment = document.createDocumentFragment();
        fragment.append(...doc.body.childNodes);
        return fragment;
    }

    // Text with its phrases coloured: a factor of length 0 is one newly typed character,
    // a factor of length k > 0 is a phrase of k characters copied from earlier text.
    function highlightedFragment(text, factorization) {
        const fragment = document.createDocumentFragment();
        let i = 0, colour = 0, newRun = "";

        const flushNew = () => {
            if (!newRun) return;
            const span = document.createElement("span");
            span.className = "hl-new";
            span.textContent = newRun;
            fragment.append(span);
            newRun = "";
        };

        for (const length of factorization) {
            if (i >= text.length) break;
            if (length === 0) {
                newRun += text[i];
                i += 1;
                continue;
            }
            flushNew();
            const span = document.createElement("span");
            span.className = `hl-copy hl-${colour}`;
            span.textContent = text.slice(i, i + length);
            fragment.append(span);
            colour = (colour + 1) % 3;
            i += length;
        }
        // Should not happen, but never hide text: anything left over is shown as new
        newRun += text.slice(i);
        flushNew();
        return fragment;
    }

    function renderPane(pane, timeLabel, snapshot) {
        pane.replaceChildren();
        pane.className = "av-pane";
        timeLabel.textContent = "";
        timeLabel.title = "";

        if (!snapshot) return;

        if (snapshot.number === 0) {
            timeLabel.textContent = snapshot.is_template ? "Predefined answer (snapshot 0)" : "Empty (snapshot 0)";
        } else {
            const date = parseTime(snapshot.timestamp);
            timeLabel.textContent = date ? formatTime(date) : "Unknown time";
            timeLabel.title = snapshot.timestamp || "";
        }

        const mode = state.answer.html_mode;
        pane.classList.add(`mode-${mode.toLowerCase()}`);
        const text = snapshot.text || "";

        if (mode === "Keep") {
            pane.append(sanitizedFragment(text));
        } else if (mode === "Show") {
            // the server already escaped the tags, so they show up as text
            pane.innerHTML = text;
        } else if (state.highlight && Array.isArray(snapshot.factorization) && snapshot.factorization.length) {
            pane.append(highlightedFragment(text, snapshot.factorization));
        } else {
            pane.textContent = text;
        }

        if (!text.trim() && mode !== "Keep") pane.classList.add("is-empty");
    }

    // ---------------------------------------------------------------- page state -> screen

    function renderSnapshots() {
        const answer = state.answer;
        if (!answer) return;

        const count = answer.n_snapshots;
        const n = state.n;
        const right = answer.snapshots[n] || null;
        const left = answer.snapshots[n - 1] || null;

        renderPane(ui.paneRight, ui.timeRight, right);
        renderPane(ui.paneLeft, ui.timeLeft, left);
        ui.paneLeft.scrollTop = 0;
        ui.paneRight.scrollTop = 0;

        // edit distance between the two
        const ed = right ? right.edit_distance : null;
        ui.edit.textContent = ed === null || ed === undefined ? "–" : ed;
        ui.max.hidden = !(right && answer.largest_edit > 0 && ed === answer.largest_edit);
        ui.edit.title = answer.computed ? "" : "Edit distances are not computed (yet) for this answer";

        // time between the two
        const t0 = parseTime(left && left.timestamp), t1 = parseTime(right && right.timestamp);
        ui.gap.textContent = t0 && t1 ? formatGap(t1 - t0) : "";

        // navigation
        ui.snapshot.value = count ? n : 0;
        ui.snapshot.max = Math.max(count, 1);
        ui.snapshotCount.textContent = count;
        ui.first.disabled = ui.prev.disabled = n <= 1;
        ui.last.disabled = ui.next.disabled = n >= count;
        ui.snapshot.disabled = count <= 1;
        ui.jump.disabled = !answer.largest_edit_snapshot;
        renderChartHandle();
    }

    // Nothing to show (the answer could not be loaded)
    function clearSnapshots() {
        for (const [pane, time] of [[ui.paneLeft, ui.timeLeft], [ui.paneRight, ui.timeRight]]) {
            pane.replaceChildren();
            pane.className = "av-pane is-empty";
            time.textContent = "";
        }
        ui.edit.textContent = ui.largest.textContent = "–";
        ui.max.hidden = true;
        ui.gap.textContent = ui.question.textContent = "";
        ui.snapshot.value = 0;
        ui.snapshotCount.textContent = "–";
        for (const control of [ui.first, ui.prev, ui.next, ui.last, ui.snapshot, ui.jump]) control.disabled = true;
        ui.toAns.href = "#";
        ui.toAns.setAttribute("aria-disabled", "true");
        ui.chartBars.replaceChildren();
        ui.chartHandle.hidden = true;
        renderFlags();
    }

    function renderAnswerInfo() {
        const answer = state.answer;
        ui.largest.textContent = answer.computed ? answer.largest_edit : "not computed";
        ui.question.textContent = `${answer.exercise_name} • Question ${answer.question_name}`;
        renderStudentNav();
        buildChart();
        renderFlags();

        if (answer.result_id) {
            ui.toAns.href = `https://ans.app/results/${answer.result_id}`;
            ui.toAns.removeAttribute("aria-disabled");
        } else {
            ui.toAns.href = "#";
            ui.toAns.setAttribute("aria-disabled", "true");
        }

        if (!answer.n_snapshots) {
            showStatus("This student has no snapshots for this question.");
        } else {
            showStatus(null);
        }
    }

    function renderStudentNav() {
        const count = state.answers.length;
        const index = state.targetIndex;
        ui.studentIndex.textContent = count ? index + 1 : "–";
        ui.studentCount.textContent = count;
        ui.studentIndex.disabled = !count;
        ui.studentPrev.disabled = !count || index <= 0;
        ui.studentNext.disabled = !count || index >= count - 1;
    }

    function renderHtmlControls() {
        ui.html.value = state.htmlMode;
        const strip = state.htmlMode === "Strip";
        ui.highlight.disabled = !strip;
        ui.highlight.setAttribute("aria-pressed", String(state.highlight));
        ui.highlight.classList.toggle("is-on", state.highlight);
        ui.highlight.title = strip
            ? (state.highlight ? "Hide the highlighting of copied phrases" : "Highlight copied phrases")
            : "Highlighting only works with HTML: Strip";
    }

    function showStatus(message, isError) {
        ui.status.hidden = !message;
        ui.status.textContent = message || "";
        ui.status.classList.toggle("error", Boolean(isError));
    }

    // ---------------------------------------------------------------- bar chart

    // One bar per snapshot 1..n, as high as the edit distance to the snapshot before it.
    // Built once per answer; moving through the snapshots only moves the handle.
    function buildChart() {
        const snapshots = state.answer.snapshots.slice(1);
        const largest = Math.max(0, ...snapshots.map((s) => s.edit_distance || 0));
        const bars = snapshots.map((snapshot) => {
            const bar = document.createElement("div");
            bar.className = "av-chart-bar";
            const ed = snapshot.edit_distance;
            bar.style.height = largest && ed ? `${100 * ed / largest}%` : "0";
            bar.title = `Snapshot ${snapshot.number}: ` +
                (ed === null || ed === undefined ? "edit distance not computed" : `edit distance ${ed}`);
            return bar;
        });
        ui.chartBars.replaceChildren(...bars);
    }

    // Put the black line in the middle of the bar of the snapshot shown on the right
    function renderChartHandle() {
        const count = state.answer ? state.answer.n_snapshots : 0;
        ui.chartHandle.hidden = !count;
        if (!count) return;
        ui.chartHandle.style.left = `${100 * (state.n - 0.5) / count}%`;
        ui.chartHandle.setAttribute("aria-valuemax", count);
        ui.chartHandle.setAttribute("aria-valuenow", state.n);
        ui.chartHandle.setAttribute("aria-valuetext", `Snapshot ${state.n} of ${count}`);
    }

    // Snapshot number of the bar under horizontal position clientX
    function snapshotAt(clientX) {
        const count = state.answer.n_snapshots;
        const rect = ui.chartBars.getBoundingClientRect();
        if (!rect.width) return state.n;
        return Math.floor((clientX - rect.left) / rect.width * count) + 1; // goTo() clamps it
    }

    // Pressing anywhere on the chart goes to that bar's snapshot; keep the button down to drag
    let dragPointer = null;

    ui.chart.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || !state.answer || !state.answer.n_snapshots) return;
        event.preventDefault(); // no text selection while dragging
        dragPointer = event.pointerId;
        ui.chart.setPointerCapture(event.pointerId);
        ui.chart.classList.add("is-dragging");
        goTo(snapshotAt(event.clientX));
    });

    ui.chart.addEventListener("pointermove", (event) => {
        if (event.pointerId !== dragPointer || !state.answer) return;
        goTo(snapshotAt(event.clientX));
    });

    function stopDragging(event) {
        if (event.pointerId !== dragPointer) return;
        dragPointer = null;
        ui.chart.classList.remove("is-dragging");
    }

    ui.chart.addEventListener("pointerup", stopDragging);
    ui.chart.addEventListener("pointercancel", stopDragging);
    ui.chart.addEventListener("lostpointercapture", stopDragging);

    // ←/→ already work everywhere; Home/End too while the line has keyboard focus
    ui.chartHandle.addEventListener("keydown", (event) => {
        if (event.key === "Home") actions.first();
        else if (event.key === "End") actions.last();
        else return;
        event.preventDefault();
    });

    // ---------------------------------------------------------------- actions

    function goTo(n) {
        const answer = state.answer;
        if (!answer || !answer.n_snapshots) return;
        n = Math.min(Math.max(Math.round(Number(n)) || 1, 1), answer.n_snapshots);
        if (n === state.n) {
            ui.snapshot.value = n; // undo an out-of-range number typed in the box
            return;
        }
        state.n = n;
        renderSnapshots();
    }

    const actions = {
        first: () => goTo(1),
        previous: () => goTo(state.n - 1),
        next: () => goTo(state.n + 1),
        last: () => state.answer && goTo(state.answer.n_snapshots),
        jumpToLargest: () => state.answer && state.answer.largest_edit_snapshot && goTo(state.answer.largest_edit_snapshot),
    };

    ui.first.addEventListener("click", actions.first);
    ui.prev.addEventListener("click", actions.previous);
    ui.next.addEventListener("click", actions.next);
    ui.last.addEventListener("click", actions.last);
    ui.jump.addEventListener("click", actions.jumpToLargest);

    ui.snapshot.addEventListener("change", () => goTo(ui.snapshot.value));
    ui.snapshot.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            goTo(ui.snapshot.value);
            ui.snapshot.select();
        } else if (event.key === "Escape") {
            ui.snapshot.value = state.n;
            ui.snapshot.blur();
        }
    });

    shortcuts.register("ArrowLeft", "Previous snapshot", actions.previous);
    shortcuts.register("ArrowRight", "Next snapshot", actions.next);

    // ---------------------------------------------------------------- flags

    const answerKey = (a) => `${a.exercise_id}/${a.question_id}/${a.response_id}`;

    // Who wrote an answer, within one assignment: the Ans user id, or else the Ans result id
    function studentKey(a) {
        if (a.user_id !== null && a.user_id !== undefined) return `user:${a.user_id}`;
        if (a.result_id !== null && a.result_id !== undefined) return `result:${a.result_id}`;
        return null;
    }

    function isFlagged(answer) {
        const key = answerKey(answer);
        return state.flags.some((f) => answerKey(f) === key);
    }

    // Is another answer by the same student (in this assignment, in any question) flagged?
    function otherAnswerFlagged(answer) {
        const student = studentKey(answer), key = answerKey(answer);
        return student !== null && state.flags.some((f) => studentKey(f) === student && answerKey(f) !== key);
    }

    // Flag button, "another answer was flagged" and the flags in the student list
    function renderFlags() {
        const answer = state.answer;
        const flagged = Boolean(answer) && isFlagged(answer);

        ui.flag.disabled = !answer || state.flagBusy;
        ui.flag.classList.toggle("is-flagged", flagged);
        ui.flag.classList.toggle("is-busy", state.flagBusy);
        ui.flag.setAttribute("aria-pressed", String(flagged));
        ui.flagLabel.textContent = flagged ? "Flagged" : "Flag possible fraud";
        ui.flag.title = flagged
            ? "This student answer is flagged as possible fraud. Click to remove the flag."
            : "Flag this student answer as possible fraud";

        ui.otherFlagged.hidden = !answer || !otherAnswerFlagged(answer);

        for (const flag of ui.studentList.querySelectorAll(".sl-flag")) {
            const summary = state.answers[Number(flag.dataset.index)];
            flag.hidden = !summary || !isFlagged(summary);
        }
    }

    async function toggleFlag() {
        const answer = state.answer;
        if (!answer || state.flagBusy) return;
        const flag = !isFlagged(answer);
        const url = `/api/flags/${answer.assignment_id}/${answer.exercise_id}/${answer.question_id}/${answer.response_id}`;

        state.flagBusy = true;
        renderFlags();
        try {
            const data = await sendJson(flag ? "PUT" : "DELETE", url);
            state.flags = data.flags;
        } catch (e) {
            alert(`Could not ${flag ? "flag" : "unflag"} this answer: ${e.message}`);
        } finally {
            state.flagBusy = false;
            renderFlags();
        }
    }

    ui.flag.addEventListener("click", toggleFlag);

    // ---------------------------------------------------------------- student answers

    // Open student answer `index` of the list, at snapshot 1
    function goToStudent(index) {
        if (!state.answers.length) return;
        index = Math.min(Math.max(index, 0), state.answers.length - 1);
        if (index === state.targetIndex) return;
        loadAnswer(index, 1);
    }

    const studentActions = {
        previous: () => goToStudent(state.targetIndex - 1),
        next: () => goToStudent(state.targetIndex + 1),
    };

    ui.studentPrev.addEventListener("click", studentActions.previous);
    ui.studentNext.addEventListener("click", studentActions.next);
    shortcuts.register("ArrowUp", "Previous student answer", studentActions.previous);
    shortcuts.register("ArrowDown", "Next student answer", studentActions.next);

    function svgIcon(pathData) {
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        const path = document.createElementNS(ns, "path");
        path.setAttribute("d", pathData);
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", "currentColor");
        path.setAttribute("stroke-width", "1.8");
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("stroke-linejoin", "round");
        svg.append(path);
        return svg;
    }

    const ICON_PERSON = "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5c.8-3.6 3.8-5.5 7.5-5.5s6.7 1.9 7.5 5.5";
    const ICON_QUESTION = "M8 4H6v17h12V4h-2M9 3h6v3H9zM9 11h6M9 15h6";
    const ICON_FLAG = "M5 21V4h12l-2.5 4.5L17 13H5";

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    // Fill the pop-up once: one row per student answer, with a bar for its largest edit
    function buildStudentList() {
        const largest = Math.max(0, ...state.answers.map((a) => a.largest_edit || 0));
        const rows = state.answers.map((answer, index) => {
            const row = element("li", "sl-item");
            const button = element("button", "sl-row");
            button.type = "button";
            button.dataset.index = index;

            button.append(element("span", "sl-nr", index + 1));

            const who = element("span", "sl-who");
            const user = element("span", "sl-user");
            user.append(svgIcon(ICON_PERSON), element("span", "", answer.user_id ?? "Unknown student"));
            // Flag dot, shown by renderFlags() when this answer is flagged
            const flag = element("span", "sl-flag");
            flag.hidden = !answer.flagged;
            flag.dataset.index = index;
            flag.title = "Flagged as possible fraud";
            flag.append(svgIcon(ICON_FLAG));
            user.append(flag);
            const where = element("span", "sl-where");
            where.append(svgIcon(ICON_QUESTION),
                element("span", "", `${answer.exercise_name} > Question ${answer.question_name}`));
            who.append(user, where);
            button.append(who);

            const barCell = element("span", "sl-bar-cell");
            if (answer.computed) {
                const bar = element("span", "sl-bar", answer.largest_edit);
                // never thinner than the number in it
                bar.style.width = largest ? `max(3.2em, ${100 * answer.largest_edit / largest}%)` : "3.2em";
                barCell.append(bar);
            } else {
                barCell.append(element("span", "sl-not-computed", "not computed"));
            }
            button.append(barCell);

            button.addEventListener("click", () => {
                ui.studentDialog.close();
                goToStudent(index);
            });
            row.append(button);
            return row;
        });
        ui.studentList.replaceChildren(...rows);
    }

    function openStudentList() {
        if (!state.answers.length) return;
        for (const row of ui.studentList.querySelectorAll(".sl-row")) {
            const current = Number(row.dataset.index) === state.targetIndex;
            row.classList.toggle("is-current", current);
            if (current) row.setAttribute("aria-current", "true");
            else row.removeAttribute("aria-current");
        }
        ui.studentDialog.showModal();
        const current = ui.studentList.querySelector(".sl-row.is-current");
        if (current) {
            current.scrollIntoView({block: "center"});
            current.focus({preventScroll: true});
        }
    }

    ui.studentIndex.addEventListener("click", openStudentList);
    ui.studentDialogClose.addEventListener("click", () => ui.studentDialog.close());
    // a click on the dark area around the pop-up closes it
    ui.studentDialog.addEventListener("click", (event) => {
        if (event.target === ui.studentDialog) ui.studentDialog.close();
    });
    // ↑/↓ move through the rows of the list, Home/End jump to the first/last one
    ui.studentList.addEventListener("keydown", (event) => {
        const rows = [...ui.studentList.querySelectorAll(".sl-row")];
        const at = rows.indexOf(document.activeElement);
        if (at < 0) return;
        const to = {ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: rows.length - 1}[event.key];
        if (to === undefined) return;
        event.preventDefault();
        const row = rows[Math.min(Math.max(to, 0), rows.length - 1)];
        row.focus({preventScroll: true});
        row.scrollIntoView({block: "nearest"});
    });

    ui.toAns.addEventListener("click", (event) => {
        if (!state.answer || !state.answer.result_id) {
            event.preventDefault();
            alert("There is no Ans result id stored for this answer, so it cannot be opened in Ans.");
        }
    });

    ui.html.addEventListener("change", () => {
        state.htmlMode = ui.html.value;
        saveSetting(HTML_MODE_KEY, state.htmlMode);
        renderHtmlControls();
        loadAnswer(state.answerIndex, state.n);
    });

    ui.highlight.addEventListener("click", () => {
        state.highlight = !state.highlight;
        saveSetting(HIGHLIGHT_KEY, state.highlight ? "on" : "off");
        renderHtmlControls();
        renderSnapshots();
    });

    // ---------------------------------------------------------------- loading

    async function getJson(url) {
        return sendJson("GET", url);
    }

    async function sendJson(method, url) {
        const response = await fetch(url, {method, headers: {"Accept": "application/json"}, cache: "no-store"});
        let data = null;
        try {
            data = await response.json();
        } catch (e) {
            // handled below
        }
        if (!response.ok) {
            throw new Error((data && data.error) || `${response.status} ${response.statusText}`);
        }
        return data;
    }

    function scopeFromUrl() {
        const params = new URLSearchParams(location.search);
        const scope = {};
        for (const key of ["assignment", "exercise", "question"]) {
            const value = params.get(key);
            if (value) scope[key] = value;
        }
        return scope;
    }

    function renderScope(scope) {
        ui.title.textContent = scope.assignment.name;
        const parts = [];
        if (scope.exercise) parts.push(scope.exercise.name);
        if (scope.question) parts.push(`Question ${scope.question.name}`);
        ui.scope.textContent = parts.length ? `Only: ${parts.join(" • ")}` : "";
        ui.course.textContent = courseLabel(scope.course);
        document.title = `FraudDetection · ${[scope.assignment.name, ...parts].join(" · ")}`;
    }

    // Load answer `index` of the scope and show snapshot `n` (default: 1)
    async function loadAnswer(index, n) {
        const summary = state.answers[index];
        if (!summary) return;
        const requestId = ++state.requestId;
        state.targetIndex = index;
        renderStudentNav();
        const url = `/api/answers/${summary.assignment_id}/${summary.exercise_id}/${summary.question_id}/` +
            `${summary.response_id}?html=${encodeURIComponent(state.htmlMode)}`;

        document.body.classList.add("is-loading");
        try {
            const answer = await getJson(url);
            if (requestId !== state.requestId) return; // a newer request is underway
            state.answer = answer;
            state.answerIndex = index;
            state.n = Math.min(Math.max(n || 1, 1), Math.max(answer.n_snapshots, 1));
            renderAnswerInfo();
            renderSnapshots();
        } catch (e) {
            if (requestId !== state.requestId) return;
            showStatus(`Could not load this answer: ${e.message}`, true);
            // Clear the screen, so ↑/↓ can still skip past this answer
            state.answer = null;
            state.answerIndex = index;
            clearSnapshots();
            renderStudentNav();
        } finally {
            if (requestId === state.requestId) document.body.classList.remove("is-loading");
        }
    }

    async function init() {
        renderHtmlControls();
        const scope = scopeFromUrl();
        if (!scope.assignment) {
            ui.title.textContent = "No assignment chosen";
            showStatus("Open an assignment, question or subquestion from the list of loaded assignments.", true);
            return;
        }

        let data;
        try {
            data = await getJson(`/api/answers?${new URLSearchParams(scope)}`);
        } catch (e) {
            ui.title.textContent = "Answers";
            showStatus(`Could not load the answers: ${e.message}`, true);
            return;
        }

        renderScope(data.scope);
        state.answers = data.answers;
        state.flags = data.flags || [];
        buildStudentList();
        renderStudentNav();

        if (!state.answers.length) {
            showStatus("There are no answers in this selection.");
            return;
        }
        // The list is sorted by largest edit, so this opens on the largest one
        await loadAnswer(0, 1);
    }

    init();
})();
