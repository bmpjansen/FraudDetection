// Answer view: two snapshots of one student answer side by side.
// Data: GET /api/answers?assignment=&exercise=&question=   (scope + answers sorted by largest edit)
//       GET /api/answers/<a>/<e>/<q>/<r>?html=Strip|Keep|Show   (one answer with all its snapshots)
// Snapshot N is shown on the right, N-1 on the left. Snapshot 0 is empty, or the predefined answer.
// N-2 and N+1 peek in at the edges of the screen; a click on one goes there.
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
        help: $("av-help"),
        helpDialog: $("help-dialog"),
        helpDialogClose: $("help-dialog-close"),
        question: $("av-question"),
        gap: $("av-gap"),
        html: $("av-html"),
        highlight: $("av-highlight"),
        track: $("av-track"),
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
        studentFlags: $("av-student-flags"),
        flagsTip: $("av-flags-tip"),
        flagsTipUser: $("ft-user"),
        flagsTipList: $("ft-list"),
        scopeDialog: $("scope-dialog"),
        scopeDialogPart: $("scope-dialog-part"),
        scopeDialogAssignment: $("scope-dialog-assignment"),
        scopeDialogCancel: $("scope-dialog-cancel"),
        scopeDialogContinue: $("scope-dialog-continue"),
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
        slots: new Map(),    // snapshot number -> its slot (pane with its time)
        slotsFor: null,      // the answer the slots show (null: build them again)
        htmlMode: loadSetting(HTML_MODE_KEY, "Strip", HTML_MODES),
        highlight: loadSetting(HIGHLIGHT_KEY, "on", ["on", "off"]) === "on",
        requestId: 0,        // to ignore answers to outdated requests
        flags: [],           // all flags of the assignment, also outside the scope (see flags.py)
        flagBusy: false,     // a flag is being saved
        pulseCheckedFor: null,   // the answer for which it was decided whether the flag count pulses
        openedViaList: null,     // the answer opened from the list under the flag count (it does not pulse)
        scope: null,         // what is being looked at (GET /api/answers: scope)
        allAnswers: null,    // the answer summaries of the whole assignment (for the list under the flag count)
        pendingAnswer: null, // the answer to open in another selection (scope pop-up)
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
            // Enter on a button or link reached with the keyboard (Tab) presses that button, as usual;
            // after a mouse click on it, Enter is the shortcut again
            if (event.key === "Enter" && target && target.closest && target.closest("button, a, [tabindex]")
                && target.matches(":focus-visible")) return;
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

    // "+ 30s", "+ 4m 10s", "+ 2h 5m", "+ 3d 4h"
    function formatGap(ms) {
        let s = Math.round(ms / 1000);
        const sign = s < 0 ? "− " : "+ ";
        s = Math.abs(s);
        const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60, sec = s % 60;
        if (d) return `${sign}${d}d${h ? ` ${h}h` : ""}`;
        if (h) return `${sign}${h}h${m ? ` ${m}m` : ""}`;
        if (m) return `${sign}${m}m${sec ? ` ${sec}s` : ""}`;
        return `${sign}${sec}s`;
    }

    // Ans gives the year a course starts in ("2025"): "25/26" (as on the landing page)
    function academicYear(year) {
        const m = String(year || "").trim().match(/^(\d{4})(?:\s*[-/]\s*\d{2,4})?$/);
        if (!m) return String(year || "").trim();
        const start = Number(m[1]);
        return String(start % 100).padStart(2, "0") + "/" + String((start + 1) % 100).padStart(2, "0");
    }

    // "2IHA10 Formal Algorithm Analysis for Premaster 25/26" (the same label as on the landing page)
    function courseLabel(course) {
        if (!course) return "";
        const year = academicYear(course.year);
        const parts = [course.code, course.name].filter(Boolean);
        if (parts.length === 0) return year ? "Course " + year : "";
        // some course names already end with their year
        if (year && !(course.name || "").includes(year) && !(course.name || "").includes(String(course.year))) {
            parts.push(year);
        }
        return parts.join(" ");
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
    // The lengths count Unicode characters (Python), not JavaScript string units: an emoji such as 👍 is
    // one character but two string units, so the text is split into characters first.
    function highlightedFragment(text, factorization) {
        const chars = Array.from(text);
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
            if (i >= chars.length) break;
            if (length === 0) {
                newRun += chars[i];
                i += 1;
                continue;
            }
            flushNew();
            const span = document.createElement("span");
            span.className = `hl-copy hl-${colour}`;
            span.textContent = chars.slice(i, i + length).join("");
            fragment.append(span);
            colour = (colour + 1) % 3;
            i += length;
        }
        // Should not happen, but never hide text: anything left over is shown as new
        newRun += chars.slice(i).join("");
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
            // the student's first snapshot, when it is just the predefined answer (see store.get_answer)
            const date = parseTime(snapshot.timestamp);
            if (date) {
                timeLabel.textContent = `${formatTime(date)} (Predefined answer)`;
                timeLabel.title = snapshot.timestamp;
            } else {
                timeLabel.textContent = snapshot.is_template ? "Predefined answer" : "Empty";
            }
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

    // ---------------------------------------------------------------- snapshots side by side
    // One slot per snapshot, placed by its number (--k); the track is moved (--n) so that n-1 and n are in
    // the middle. Only the slots of n-2 .. n+1 are kept.

    function makeSlot(k, snapshot) {
        const slot = element("div", "av-slot");
        slot.style.setProperty("--k", k);
        slot.dataset.k = k;
        const time = element("div", "av-time");
        const label = element("span");
        time.append(label);
        const pane = element("div", "av-pane");
        slot.append(time, pane);
        renderPane(pane, label, snapshot);
        return slot;
    }

    // Make sure the slots of n-2 .. n+1 exist (the two in the middle always, the peeking ones if there
    // is such a snapshot), and remove all others.
    function syncSlots() {
        const answer = state.answer, n = state.n;
        for (let k = n - 2; k <= n + 1; k++) {
            const middle = k === n - 1 || k === n;
            const snapshot = (answer && answer.snapshots[k]) || null;
            if (state.slots.has(k) || (!middle && !snapshot)) continue;
            const slot = makeSlot(k, snapshot);
            // keep them in order of number, so they are in the right order when stacked
            const after = [...state.slots.keys()].filter((j) => j > k).sort((a, b) => a - b)[0];
            ui.track.insertBefore(slot, after === undefined ? null : state.slots.get(after));
            state.slots.set(k, slot);
        }
        for (const [k, slot] of state.slots) {
            if (k < n - 2 || k > n + 1) {
                slot.remove();
                state.slots.delete(k);
                continue;
            }
            const peek = k !== n - 1 && k !== n;
            slot.classList.toggle("is-peek", peek);
            slot.title = peek ? (k < n ? "Previous snapshot" : "Next snapshot") : "";
            if (peek) slot.setAttribute("aria-hidden", "true");
            else slot.removeAttribute("aria-hidden");
        }
    }

    // Move the track to state.n
    function moveTrack() {
        if (state.slotsFor !== state.answer) {
            ui.track.replaceChildren();
            state.slots.clear();
            state.slotsFor = state.answer;
        }
        ui.track.style.setProperty("--n", state.n);
        syncSlots();
    }

    // A click on a snapshot peeking in at the side goes to it
    ui.track.addEventListener("click", (event) => {
        const slot = event.target.closest(".av-slot.is-peek");
        if (!slot) return;
        if (Number(slot.dataset.k) < state.n) actions.previous();
        else actions.next();
    });

    // ---------------------------------------------------------------- page state -> screen

    // Show snapshot state.n (and n-1)
    function renderSnapshots() {
        const answer = state.answer;
        if (!answer) return;

        const count = answer.n_snapshots;
        const n = state.n;
        const right = answer.snapshots[n] || null;
        const left = answer.snapshots[n - 1] || null;

        moveTrack();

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
        state.slotsFor = null;
        state.slots.clear();
        ui.track.style.setProperty("--n", 1);
        ui.track.replaceChildren(...[0, 1].map((k) => {
            const slot = makeSlot(k, null);
            slot.querySelector(".av-pane").classList.add("is-empty");
            return slot;
        }));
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
        const columns = snapshots.map((snapshot) => {
            // The column is as high as the chart, so the bar lights up wherever a click would go to it
            const column = element("div", "av-chart-col");
            const bar = element("div", "av-chart-bar");
            const ed = snapshot.edit_distance;
            bar.style.setProperty("--h", largest && ed ? String(ed / largest) : "0");
            column.title = `Snapshot ${snapshot.number}: ` +
                (ed === null || ed === undefined ? "edit distance not computed" : `edit distance ${ed}`);
            column.append(bar);
            return column;
        });
        ui.chartBars.replaceChildren(...columns);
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
    shortcuts.register("Home", "First snapshot", actions.first);
    shortcuts.register("End", "Last snapshot", actions.last);
    shortcuts.register("j", "Jump to the largest edit", actions.jumpToLargest);
    shortcuts.register("J", "Jump to the largest edit", actions.jumpToLargest);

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

    // Number of flagged answers by the same student (in this assignment, in any question, this one included)
    function studentFlagCount(answer) {
        const student = studentKey(answer);
        return student === null ? 0 : state.flags.filter((f) => studentKey(f) === student).length;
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
            ? "This student answer is flagged as possible fraud. Click to remove the flag (F)."
            : "Flag this student answer as possible fraud (F)";

        renderStudentFlags();
        // A red pulse draws attention to the flag count, once, when an answer is opened by a student with
        // a flagged answer; not when this answer itself is flagged, nor when it was opened from the list
        // under the flag count.
        const key = answer ? answerKey(answer) : null;
        if (key !== null && key !== state.pulseCheckedFor) {
            state.pulseCheckedFor = key;
            const viaList = key === state.openedViaList;
            state.openedViaList = null;
            ui.otherFlagged.classList.remove("is-pulsing");   // stops a pulse of the previous answer
            if (studentFlagCount(answer) > 0 && !flagged && !viaList) {
                void ui.otherFlagged.offsetWidth; // restart the animation
                ui.otherFlagged.classList.add("is-pulsing");
            }
        }

        for (const flag of ui.studentList.querySelectorAll(".sl-flag")) {
            const summary = state.answers[Number(flag.dataset.index)];
            flag.hidden = !summary || !isFlagged(summary);
        }
    }

    // ---------------------------------------------------------------- answers by this student

    // "2 answers by this student were flagged" (in this assignment, this answer included), grey if none,
    // and the list under it of all answers by this student to the assignment
    function renderStudentFlags() {
        const answer = state.answer;
        const student = answer ? studentKey(answer) : null;
        ui.studentFlags.hidden = student === null;
        if (student === null) return;

        const count = studentFlagCount(answer);
        ui.otherFlagged.textContent = count === 0 ? "No answers by this student were flagged"
            : count === 1 ? "1 answer by this student was flagged"
            : `${count} answers by this student were flagged`;
        ui.otherFlagged.classList.toggle("is-none", count === 0);
        ui.flagsTipUser.textContent = answer.user_id ?? "Unknown student";

        if (!state.allAnswers) {
            ui.flagsTipList.replaceChildren(element("li", "ft-status", "Loading…"));
            return;
        }
        const mine = state.allAnswers.filter((a) => studentKey(a) === student).sort(byQuestion);
        const largest = Math.max(0, ...mine.map((a) => a.largest_edit || 0));
        const current = answerKey(answer);
        ui.flagsTipList.replaceChildren(...mine.map((a) => {
            const row = element("li");
            const button = element("button", "ft-row");
            button.type = "button";
            const isCurrent = answerKey(a) === current;
            button.classList.toggle("is-current", isCurrent);
            if (isCurrent) button.setAttribute("aria-current", "true");
            button.title = isCurrent ? "This is the answer you are looking at" : "Open this answer";

            const where = element("span", "ft-where");
            where.append(element("span", "ft-exercise", a.exercise_name),
                element("span", "ft-question", `\u00a0• Question ${a.question_name}`));
            where.title = `${a.exercise_name} • Question ${a.question_name}`;

            const flagCell = element("span", "ft-flag-cell");
            if (isFlagged(a)) {
                const flag = element("span", "sl-flag");
                flag.title = "Flagged as possible fraud";
                flag.append(svgIcon(ICON_FLAG));
                flagCell.append(flag);
            }

            const barCell = element("span", "sl-bar-cell");
            if (a.computed) {
                const bar = element("span", "sl-bar", a.largest_edit);
                bar.style.width = largest ? `max(2.8em, ${100 * a.largest_edit / largest}%)` : "2.8em";
                barCell.append(bar);
            } else {
                barCell.append(element("span", "sl-not-computed", "not computed"));
            }

            button.append(where, flagCell, barCell);
            button.addEventListener("click", () => openOtherAnswer(a));
            row.append(button);
            return row;
        }));
    }

    // Order of the assignment: by exercise, then question ("a" .. "z", "aa", ...)
    function byQuestion(a, b) {
        return a.exercise_id - b.exercise_id
            || a.question_name.length - b.question_name.length
            || a.question_name.localeCompare(b.question_name, undefined, {numeric: true});
    }

    // Open an answer from the list: here if it is in the current selection, otherwise (after asking)
    // in the list of all answers to the assignment
    function openOtherAnswer(target) {
        const key = answerKey(target);
        if (state.answer && answerKey(state.answer) === key) return;
        const index = state.answers.findIndex((a) => answerKey(a) === key);
        if (document.activeElement) document.activeElement.blur(); // closes the list (when opened with the keyboard)
        if (index >= 0) {
            state.openedViaList = key;
            goToStudent(index);
            return;
        }
        state.pendingAnswer = target;
        ui.scopeDialogPart.replaceChildren(...scopeDescription(state.scope, true));
        ui.scopeDialogAssignment.textContent = state.scope.assignment.name;
        ui.scopeDialog.showModal();
        ui.scopeDialogContinue.focus();
    }

    ui.scopeDialogCancel.addEventListener("click", () => ui.scopeDialog.close());
    ui.scopeDialog.addEventListener("click", (event) => {
        if (event.target === ui.scopeDialog) ui.scopeDialog.close();
    });
    ui.scopeDialogContinue.addEventListener("click", () => {
        const a = state.pendingAnswer;
        if (!a) return;
        location.href = `/answers?${new URLSearchParams({
            assignment: a.assignment_id, answer: answerKey(a)})}`;
    });

    // Keep the list inside the window: move it sideways (the triangle keeps pointing at the tag)
    function placeFlagsTip() {
        ui.flagsTip.style.setProperty("--shift", "0px");
        const rect = ui.flagsTip.getBoundingClientRect();
        const margin = 8;
        let shift = 0;
        if (rect.right > window.innerWidth - margin) shift = window.innerWidth - margin - rect.right;
        if (rect.left + shift < margin) shift = margin - rect.left;
        ui.flagsTip.style.setProperty("--shift", `${shift}px`);
    }
    ui.studentFlags.addEventListener("mouseenter", placeFlagsTip);
    ui.studentFlags.addEventListener("focusin", placeFlagsTip);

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
    shortcuts.register("f", "Flag or unflag this student answer", toggleFlag);
    shortcuts.register("F", "Flag or unflag this student answer", toggleFlag);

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
    shortcuts.register("Enter", "Next student answer", studentActions.next);

    // Filled icon (Material Symbols, rounded, as in the mockups); its colour is the text colour
    function svgIcon(icon) {
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("viewBox", icon.viewBox);
        svg.setAttribute("class", "icon");
        svg.setAttribute("aria-hidden", "true");
        const path = document.createElementNS(ns, "path");
        path.setAttribute("d", icon.d);
        svg.append(path);
        return svg;
    }

    const ICON_PERSON = {viewBox: "0 0 16.00 16.00", d: "m 5.17,6.83 q -1.17,-1.17 -1.17,-2.82 q 0,-1.65 1.17,-2.82 q 1.18,-1.17 2.82,-1.18 q 1.64,0 2.82,1.18 q 1.18,1.19 1.16,2.82 q -0.01,1.62 -1.16,2.82 q -1.14,1.19 -2.82,1.17 q -1.68,0 -2.82,-1.17 z m -5.17,7.17 l 0,-0.80 q 0,-0.85 0.44,-1.56 q 0.44,-0.70 1.16,-1.09 q 1.54,-0.78 3.14,-1.15 q 1.60,-0.38 3.25,-0.39 q 1.64,0 3.25,0.39 q 1.59,0.39 3.14,1.15 q 0.72,0.38 1.16,1.09 q 0.44,0.70 0.44,1.56 l 0,0.80 q 0,0.81 -0.59,1.40 q -0.58,0.59 -1.40,0.59 l -12.00,0 q -0.82,0 -1.40,-0.59 q -0.59,-0.58 -0.59,-1.40 z m 2.00,0 l 12.00,0 l 0,-0.80 q 0,-0.27 -0.13,-0.49 q -0.13,-0.22 -0.35,-0.35 q -1.35,-0.67 -2.72,-1.00 q -1.37,-0.32 -2.77,-0.34 q -1.40,0 -2.77,0.34 q -1.35,0.34 -2.72,1.00 q -0.21,0.13 -0.35,0.35 q -0.13,0.22 -0.13,0.49 z m 7.40,-8.59 q 0.59,-0.58 0.59,-1.40 q 0,-0.82 -0.59,-1.41 q -0.58,-0.58 -1.40,-0.58 q -0.82,0 -1.40,0.58 q -0.59,0.58 -0.59,1.41 q 0,0.81 0.59,1.40 q 0.58,0.58 1.40,0.58 q 0.82,0 1.40,-0.58 z m -1.40,-1.40 z m 0,10.00 z"};
    const ICON_QUESTION = {viewBox: "0 0 16.16 17.96", d: "m 1.79,17.95 q -0.74,0 -1.26,-0.52 q -0.52,-0.52 -0.52,-1.26 l 0,-12.57 q 0,-0.74 0.52,-1.26 q 0.52,-0.52 1.26,-0.52 l 3.77,0 q 0.28,-0.80 0.97,-1.30 q 0.69,-0.49 1.53,-0.49 q 0.84,0 1.53,0.49 q 0.69,0.49 0.97,1.30 l 3.77,0 q 0.74,0 1.26,0.52 q 0.52,0.52 0.52,1.26 l 0,12.57 q 0,0.73 -0.52,1.26 q -0.52,0.52 -1.26,0.52 z m 0,-1.79 l 12.57,0 l 0,-12.57 l -12.57,0 z m 2.69,-1.79 l 4.48,0 q 0.38,0 0.63,-0.26 q 0.26,-0.25 0.26,-0.63 q 0,-0.38 -0.26,-0.63 q -0.26,-0.25 -0.63,-0.26 l -4.48,0 q -0.37,0 -0.63,0.26 q -0.26,0.26 -0.26,0.63 q 0,0.37 0.26,0.63 q 0.26,0.26 0.63,0.26 z m 0,-3.59 l 7.18,0 q 0.38,0 0.63,-0.26 q 0.26,-0.25 0.26,-0.63 q 0,-0.38 -0.26,-0.63 q -0.26,-0.25 -0.63,-0.26 l -7.18,0 q -0.37,0 -0.63,0.26 q -0.26,0.26 -0.26,0.63 q 0,0.37 0.26,0.63 q 0.26,0.26 0.63,0.26 z m 0,-3.59 l 7.18,0 q 0.38,0 0.63,-0.26 q 0.25,-0.26 0.26,-0.63 q 0,-0.38 -0.26,-0.63 q -0.26,-0.25 -0.63,-0.26 l -7.18,0 q -0.37,0 -0.63,0.26 q -0.26,0.26 -0.26,0.63 q 0,0.37 0.26,0.63 q 0.26,0.26 0.63,0.26 z m 4.07,-4.45 q 0.18,-0.18 0.18,-0.48 q 0,-0.29 -0.18,-0.48 q -0.18,-0.18 -0.48,-0.18 q -0.29,0 -0.48,0.18 q -0.18,0.18 -0.18,0.48 q 0,0.28 0.18,0.48 q 0.18,0.19 0.48,0.18 q 0.29,0 0.48,-0.18 z m -6.76,13.43 l 0,-12.57 z"};
    const ICON_FLAG = {viewBox: "0 0 17.12 19.40", d: "m 2.28,11.41 l 0,6.84 q 0,0.49 -0.33,0.81 q -0.33,0.31 -0.81,0.33 q -0.47,0 -0.81,-0.33 q -0.33,-0.31 -0.33,-0.81 l 0,-17.11 q 0,-0.49 0.33,-0.81 q 0.33,-0.31 0.81,-0.33 l 8.19,0 q 0.39,0 0.71,0.25 q 0.31,0.25 0.38,0.66 l 0.28,1.36 l 5.24,0 q 0.49,0 0.81,0.33 q 0.31,0.33 0.33,0.81 l 0,9.12 q 0,0.47 -0.33,0.81 q -0.33,0.33 -0.81,0.33 l -5.90,0 q -0.39,0 -0.71,-0.25 q -0.31,-0.25 -0.39,-0.66 l -0.28,-1.36 z m 8.73,0 l 3.82,0 l 0,-6.84 l -5.04,0 q -0.39,0 -0.71,-0.26 q -0.31,-0.26 -0.39,-0.65 l -0.28,-1.36 l -6.10,0 l 0,6.84 l 7.33,0 q 0.39,0 0.71,0.25 q 0.31,0.25 0.38,0.66 z m -2.45,-4.56 z"};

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

            // the number gets smaller when it has many digits, so it stays inside its square
            const nr = element("span", "sl-nr", index + 1);
            nr.style.setProperty("--digits", String(index + 1).length);
            button.append(nr);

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
                element("span", "", `${answer.exercise_name} • Question ${answer.question_name}`));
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

    // ---------------------------------------------------------------- help pop-up

    function openHelp() {
        ui.helpDialog.showModal();
        ui.helpDialogClose.focus();
    }
    ui.help.addEventListener("click", openHelp);
    ui.helpDialogClose.addEventListener("click", () => ui.helpDialog.close());
    // a click on the dark area around the pop-up closes it
    ui.helpDialog.addEventListener("click", (event) => {
        if (event.target === ui.helpDialog) ui.helpDialog.close();
    });
    shortcuts.register("?", "Help for the HTML and highlighting options", openHelp);

    ui.toAns.addEventListener("click", (event) => {
        if (!state.answer || !state.answer.result_id) {
            event.preventDefault();
            alert("There is no Ans result id stored for this answer, so it cannot be opened in Ans.");
        }
    });

    ui.html.addEventListener("change", () => {
        state.htmlMode = ui.html.value;
        saveSetting(HTML_MODE_KEY, state.htmlMode);
        // leave the dropdown, so the arrow keys go through the snapshots again instead of its options
        ui.html.blur();
        renderHtmlControls();
        loadAnswer(state.answerIndex, state.n);
    });

    ui.highlight.addEventListener("click", () => {
        state.highlight = !state.highlight;
        saveSetting(HIGHLIGHT_KEY, state.highlight ? "on" : "off");
        renderHtmlControls();
        state.slotsFor = null; // build the panes again, with or without the highlighting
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
        for (const key of ["assignment", "exercise", "question", "user", "result", "flagged"]) {
            const value = params.get(key);
            if (value) scope[key] = value;
        }
        return scope;
    }

    // What part of the assignment is shown, as nodes: "Chaining • Question b", "answers by 👤 7",
    // "flagged answers" (joined with " • "). forSentence: worded to follow "You are viewing only ...".
    function scopeDescription(scope, forSentence) {
        const parts = [];
        const place = [];
        if (scope.exercise) place.push(scope.exercise.name);
        if (scope.question) place.push(`Question ${scope.question.name}`);
        if (place.length) {
            parts.push(forSentence ? ["the answers to ", bold(place.join(" • "))] : [place.join(" • ")]);
        }
        if (scope.student) {
            const who = element("span", "scope-student");
            who.append(svgIcon(ICON_PERSON),
                bold(String(scope.student.user_id ?? `result ${scope.student.result_id}`)));
            parts.push([forSentence ? "the answers by " : "answers by ", who]);
        }
        if (scope.flagged) parts.push(forSentence ? ["the ", bold("flagged answers")] : ["flagged answers"]);
        const nodes = [];
        parts.forEach((part, i) => {
            if (i) nodes.push(forSentence ? " and " : " • ");
            nodes.push(...part);
        });
        return nodes;
    }

    function bold(text) {
        return element("b", "", text);
    }

    function renderScope(scope) {
        state.scope = scope;
        ui.title.textContent = scope.assignment.name;
        const description = scopeDescription(scope, false);
        ui.scope.replaceChildren(...(description.length ? ["Only: ", ...description] : []));
        ui.course.textContent = courseLabel(scope.course);
        document.title = `FraudDetection · ${[scope.assignment.name, ui.scope.textContent.replace(/^Only: /, "")]
            .filter(Boolean).join(" • ")}`;
    }

    // All answers of the assignment, for the list under the flag count: the same list when the whole
    // assignment is viewed, otherwise fetched once
    async function loadAllAnswers(scope) {
        if (!scope.exercise && !scope.question && !scope.user && !scope.result && !scope.flagged) {
            state.allAnswers = state.answers;
        } else {
            try {
                const data = await getJson(`/api/answers?${new URLSearchParams({assignment: scope.assignment})}`);
                state.allAnswers = data.answers;
            } catch (e) {
                state.allAnswers = [];
            }
        }
        renderStudentFlags();
    }

    // Load answer `index` of the scope and show snapshot `n` (default: 1)
    async function loadAnswer(index, n) {
        const summary = state.answers[index];
        if (!summary) return;
        const requestId = ++state.requestId;
        // another student answer: a pulse that is still playing stops right away (the new answer decides
        // for itself whether it pulses, see renderFlag)
        if (state.answer && answerKey(state.answer) !== answerKey(summary)) {
            ui.otherFlagged.classList.remove("is-pulsing");
        }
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

    // The placeholders shimmer until the first answer is shown (or it is clear there is none)
    function doneInitialLoading() {
        document.body.classList.remove("is-initial-loading");
    }

    async function init() {
        renderHtmlControls();
        try {
            await initAnswers();
        } finally {
            doneInitialLoading();
        }
    }

    async function initAnswers() {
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
        loadAllAnswers(scope);

        if (!state.answers.length) {
            showStatus("There are no answers in this selection.");
            return;
        }
        // ?answer=<exercise>/<question>/<response> opens that answer (see openOtherAnswer); otherwise the
        // list is sorted by largest edit, so this opens on the largest one
        const wanted = new URLSearchParams(location.search).get("answer");
        const index = wanted ? Math.max(0, state.answers.findIndex((a) => answerKey(a) === wanted)) : 0;
        if (wanted) {
            state.openedViaList = wanted;   // opened from the list under the flag count: no pulse
            const url = new URL(location.href);
            url.searchParams.delete("answer");   // so a reload starts at the top of the list again
            history.replaceState(null, "", url);
        }
        await loadAnswer(index, 1);
    }

    // ---------------------------------------------------------------- layout of the buttons under the snapshots

    // "Jump to largest edit" | the arrows | flag and To ANS: on one line while they fit (app.css moves the
    // arrows off the middle only as far as needed). When they do not fit, the arrows go on a line of their
    // own and the other buttons together on the line below ("is-stacked").
    (function () {
        const controls = document.querySelector(".av-controls");
        if (!controls || !window.ResizeObserver) return;
        const parts = [".av-jump", ".av-snapshot-nav", ".av-controls-right"].map((s) => controls.querySelector(s));

        function fit() {
            const wasStacked = controls.classList.contains("is-stacked");
            controls.classList.remove("is-stacked");   // measured on one line; no paint happens in between
            const gap = parseFloat(getComputedStyle(controls).columnGap) || 0;
            const needed = parts.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0) + 2 * gap;
            const stacked = needed > controls.clientWidth + 0.5;
            controls.classList.toggle("is-stacked", stacked);
            if (stacked !== wasStacked) document.body.offsetHeight;   // layout once more with the new class
        }

        new ResizeObserver(fit).observe(controls);
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
    })();

    init();
})();
