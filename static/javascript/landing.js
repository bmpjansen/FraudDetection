// Landing page: the loaded assignments, grouped by course (data from GET /api/assignments).

(function () {
    "use strict";

    const EXPANDED_KEY = "fraudDetection.expanded";
    const COLLAPSED_COURSES_KEY = "fraudDetection.collapsedCourses";

    const list = document.getElementById("assignment-list");
    const deleteDialog = document.getElementById("delete-dialog");
    const deleteName = document.getElementById("delete-name");
    const deleteError = document.getElementById("delete-error");
    const deleteConfirm = document.getElementById("delete-confirm");
    const addDialog = document.getElementById("add-dialog");
    const retrievalList = document.getElementById("retrieval-list");
    const retrievalSection = document.getElementById("retrieval-section");
    const incompleteSection = document.getElementById("incomplete-section");
    const incompleteList = document.getElementById("incomplete-list");
    const flagsDialog = document.getElementById("flags-dialog");
    const flagsScopeName = document.getElementById("fd-scope-name");
    const flagsScopeSub = document.getElementById("fd-scope-sub");
    const flagsOpenAll = document.getElementById("fd-open-all");
    const flagsFlaggedAnswers = document.getElementById("fd-flagged-answers");
    const flagsStatus = document.getElementById("fd-status");
    const flagsList = document.getElementById("fd-list");
    const flagsTitle = document.getElementById("flags-dialog-title");

    let pendingDelete = null; // assignment waiting for confirmation
    let flagsRequest = 0;     // number of the latest flag overview request (older answers are ignored)
    let flagsShown = null;    // {students, expected}: what the flag overview pop-up shows
    let lastData = null;      // the last answer of GET /api/assignments (rendered again when the order changes)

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

    // courses whose assignments are hidden (a click on the course name), by course key
    function loadCollapsedCourses() {
        try {
            return new Set(JSON.parse(localStorage.getItem(COLLAPSED_COURSES_KEY) || "[]"));
        } catch (e) {
            return new Set();
        }
    }

    const collapsedCourses = loadCollapsedCourses();

    function saveCollapsedCourses() {
        try {
            localStorage.setItem(COLLAPSED_COURSES_KEY, JSON.stringify([...collapsedCourses]));
        } catch (e) {
            // not important: the course is just shown open next time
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

    // Icons of the mockups (Material Symbols, rounded), filled with the text colour
    const FLAG_ICON = '<svg class="icon flag-icon" viewBox="0 0 17.12 19.40" aria-hidden="true"><path d="m 2.28,11.41 l 0,6.84 q 0,0.49 -0.33,0.81 q -0.33,0.31 -0.81,0.33 q -0.47,0 -0.81,-0.33 q -0.33,-0.31 -0.33,-0.81 l 0,-17.11 q 0,-0.49 0.33,-0.81 q 0.33,-0.31 0.81,-0.33 l 8.19,0 q 0.39,0 0.71,0.25 q 0.31,0.25 0.38,0.66 l 0.28,1.36 l 5.24,0 q 0.49,0 0.81,0.33 q 0.31,0.33 0.33,0.81 l 0,9.12 q 0,0.47 -0.33,0.81 q -0.33,0.33 -0.81,0.33 l -5.90,0 q -0.39,0 -0.71,-0.25 q -0.31,-0.25 -0.39,-0.66 l -0.28,-1.36 z m 8.73,0 l 3.82,0 l 0,-6.84 l -5.04,0 q -0.39,0 -0.71,-0.26 q -0.31,-0.26 -0.39,-0.65 l -0.28,-1.36 l -6.10,0 l 0,6.84 l 7.33,0 q 0.39,0 0.71,0.25 q 0.31,0.25 0.38,0.66 z m -2.45,-4.56 z"/></svg>';
    const CHEVRON_ICON = '<svg class="icon chevron" viewBox="0 0 8.78 14.91" aria-hidden="true"><path d="m 5.59,7.45 l -5.21,5.21 q -0.36,0.37 -0.36,0.93 q 0,0.56 0.36,0.93 q 0.36,0.37 0.93,0.36 q 0.57,-0.01 0.93,-0.36 l 6.15,-6.15 q 0.20,-0.20 0.28,-0.44 q 0.08,-0.24 0.09,-0.49 q 0.01,-0.25 -0.08,-0.50 q -0.09,-0.25 -0.29,-0.42 l -6.15,-6.15 q -0.37,-0.36 -0.93,-0.36 q -0.56,0 -0.93,0.36 q -0.37,0.37 -0.37,0.93 q 0,0.56 0.37,0.93 z"/></svg>';
    // a person with a flag (flagged-student.svg): the number of flagged students of an assignment
    const FLAGGED_STUDENT_ICON = '<svg class="icon flag-icon student-flag-icon" viewBox="124.87299 297.21479 7.7313515 6.7394881" aria-hidden="true"><path d="M 127.96014 297.21479 C 127.53819 297.21737 127.17543 297.36905 126.87183 297.67006 C 126.56825 297.97108 126.41657 298.33385 126.41657 298.75837 C 126.41657 299.18289 126.56825 299.54721 126.87183 299.8508 C 127.16514 300.14916 127.52791 300.29979 127.96014 300.30246 C 128.39238 300.30502 128.75671 300.15284 129.05258 299.84667 C 129.34893 299.54051 129.49957 299.17774 129.50423 298.75837 C 129.50938 298.339 129.35874 297.97623 129.05258 297.67006 C 128.74641 297.3638 128.38209 297.21212 127.96014 297.21479 z M 127.96014 297.98684 C 128.17111 297.98684 128.3525 298.06242 128.50429 298.21421 C 128.6561 298.36602 128.73219 298.54741 128.73219 298.75837 C 128.73219 298.96934 128.6561 299.15072 128.50429 299.30252 C 128.3525 299.45431 128.17111 299.53041 127.96014 299.53041 C 127.74917 299.53041 127.56777 299.45431 127.41599 299.30252 C 127.26418 299.15072 127.18861 298.96934 127.18861 298.75837 C 127.18861 298.54741 127.26418 298.36602 127.41599 298.21421 C 127.56777 298.06242 127.74917 297.98684 127.96014 297.98684 z M 127.96014 300.68796 C 127.53563 300.69054 127.11761 300.74109 126.70595 300.83886 C 126.2943 300.93662 125.8893 301.0857 125.49052 301.28638 C 125.30528 301.38414 125.15621 301.52436 125.04301 301.70702 C 124.9298 301.88969 124.87299 302.09036 124.87299 302.30905 L 124.87299 302.61756 C 124.87299 302.82853 124.94908 303.00992 125.10088 303.16171 C 125.25268 303.31351 125.43406 303.38961 125.64504 303.38961 L 128.88256 303.38961 A 2.237416 2.237416 0 0 1 128.32032 302.61756 L 125.64504 302.61756 L 125.64504 302.30905 C 125.64504 302.23955 125.6633 302.17543 125.6993 302.1163 C 125.73527 302.05973 125.78119 302.01437 125.83779 301.98091 C 126.19027 301.81109 126.54157 301.68131 126.89147 301.59127 C 127.24138 301.50109 127.59789 301.45734 127.96066 301.46001 C 128.02244 301.46046 128.08365 301.46234 128.14514 301.46518 A 2.237416 2.237416 0 0 1 128.37407 300.70243 C 128.23684 300.69204 128.09874 300.68709 127.96014 300.68796 z "/><path d="m 129.58147,302.02795 v 1.08927 q 0,0.078 -0.0526,0.12888 -0.0526,0.0508 -0.12889,0.0526 -0.0762,0 -0.12889,-0.0526 -0.0526,-0.0508 -0.0526,-0.12888 v -2.72315 q 0,-0.078 0.0526,-0.1289 0.0526,-0.0508 0.12889,-0.0526 h 1.30348 q 0.0635,0 0.11437,0.0399 0.0509,0.0399 0.0618,0.10529 l 0.0453,0.21786 h 0.8351 q 0.0781,0 0.1289,0.0526 0.0509,0.0526 0.0526,0.1289 v 1.45234 q 0,0.0763 -0.0526,0.1289 -0.0526,0.0526 -0.1289,0.0526 h -0.93857 q -0.0635,0 -0.11438,-0.0399 -0.0509,-0.0399 -0.0635,-0.10529 l -0.0453,-0.21785 z m 1.38881,0 h 0.60816 v -1.08925 h -0.80242 q -0.0635,0 -0.11437,-0.0418 -0.0509,-0.0418 -0.0635,-0.10347 l -0.0453,-0.21786 h -0.97125 v 1.08926 h 1.16732 q 0.0635,0 0.11437,0.0399 0.0509,0.0399 0.0618,0.1053 z m -0.39032,-0.72617 z" stroke="currentColor" stroke-width="0.181801"/></svg>';
    const PERSON_ICON = '<svg class="icon" viewBox="0 0 16.00 16.00" aria-hidden="true"><path d="m 5.17,6.83 q -1.17,-1.17 -1.17,-2.82 q 0,-1.65 1.17,-2.82 q 1.18,-1.17 2.82,-1.18 q 1.64,0 2.82,1.18 q 1.18,1.19 1.16,2.82 q -0.01,1.62 -1.16,2.82 q -1.14,1.19 -2.82,1.17 q -1.68,0 -2.82,-1.17 z m -5.17,7.17 l 0,-0.80 q 0,-0.85 0.44,-1.56 q 0.44,-0.70 1.16,-1.09 q 1.54,-0.78 3.14,-1.15 q 1.60,-0.38 3.25,-0.39 q 1.64,0 3.25,0.39 q 1.59,0.39 3.14,1.15 q 0.72,0.38 1.16,1.09 q 0.44,0.70 0.44,1.56 l 0,0.80 q 0,0.81 -0.59,1.40 q -0.58,0.59 -1.40,0.59 l -12.00,0 q -0.82,0 -1.40,-0.59 q -0.59,-0.58 -0.59,-1.40 z m 2.00,0 l 12.00,0 l 0,-0.80 q 0,-0.27 -0.13,-0.49 q -0.13,-0.22 -0.35,-0.35 q -1.35,-0.67 -2.72,-1.00 q -1.37,-0.32 -2.77,-0.34 q -1.40,0 -2.77,0.34 q -1.35,0.34 -2.72,1.00 q -0.21,0.13 -0.35,0.35 q -0.13,0.22 -0.13,0.49 z m 7.40,-8.59 q 0.59,-0.58 0.59,-1.40 q 0,-0.82 -0.59,-1.41 q -0.58,-0.58 -1.40,-0.58 q -0.82,0 -1.40,0.58 q -0.59,0.58 -0.59,1.41 q 0,0.81 0.59,1.40 q 0.58,0.58 1.40,0.58 q 0.82,0 1.40,-0.58 z m -1.40,-1.40 z m 0,10.00 z"/></svg>';
    const EXTERNAL_ICON = '<svg class="icon" viewBox="0 0 15.70 15.70" aria-hidden="true"><path d="m 1.74,15.70 q -0.72,0 -1.22,-0.51 q -0.50,-0.51 -0.51,-1.22 l 0,-12.21 q 0,-0.72 0.51,-1.22 q 0.51,-0.50 1.22,-0.51 l 5.23,0 q 0.37,0 0.61,0.25 q 0.24,0.25 0.25,0.61 q 0,0.36 -0.25,0.61 q -0.25,0.25 -0.61,0.25 l -5.23,0 l 0,12.21 l 12.21,0 l 0,-5.23 q 0,-0.37 0.25,-0.61 q 0.25,-0.24 0.61,-0.25 q 0.37,0 0.61,0.25 q 0.24,0.25 0.25,0.61 l 0,5.23 q 0,0.71 -0.51,1.22 q -0.51,0.51 -1.22,0.51 z m 12.21,-12.73 l -7.50,7.50 q -0.24,0.24 -0.61,0.24 q -0.36,0 -0.61,-0.24 q -0.24,-0.24 -0.23,-0.61 q 0,-0.36 0.24,-0.61 l 7.49,-7.50 l -2.26,0 q -0.36,0 -0.61,-0.25 q -0.25,-0.25 -0.25,-0.61 q 0,-0.37 0.25,-0.61 q 0.25,-0.24 0.61,-0.25 l 4.36,0 q 0.37,0 0.61,0.25 q 0.24,0.25 0.25,0.61 l 0,4.36 q 0,0.36 -0.25,0.61 q -0.25,0.25 -0.61,0.25 q -0.36,0 -0.61,-0.25 q -0.25,-0.25 -0.25,-0.61 z"/></svg>';
    const BIN_ICON = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7,21q-0.82,0-1.41-0.59T5,19V6Q4.58,6 4.29,5.71Q4,5.43 4,5T4.29,4.29T5,4H9Q9,3.57 9.29,3.29Q9.58,3 10,3h4q0.43,0 0.71,0.29T15,4h4q0.43,0 0.71,0.29T20,5T19.71,5.71T19,6V19q0,0.82-0.59,1.41T17,21H7ZM17,6H7V19H17V6ZM10.71,16.71Q11,16.43 11,16V9q0-0.43-0.29-0.71T10,8Q9.58,8 9.29,8.29T9,9v7q0,0.43 0.29,0.71Q9.58,17 10,17t0.71-0.29Zm4,0Q15,16.43 15,16V9q0-0.43-0.29-0.71T14,8T13.29,8.29T13,9v7q0,0.43 0.29,0.71T14,17t0.71-0.29ZM7,6V19V6Z"/></svg>';
    // Material Symbols Rounded "description": the Generate report buttons in the flag list
    const REPORT_ICON = '<svg class="icon" viewBox="0 -960 960 960" aria-hidden="true"><path d="M360-240h240q17 0 28.5-11.5T640-280q0-17-11.5-28.5T600-320H360q-17 0-28.5 11.5T320-280q0 17 11.5 28.5T360-240Zm0-160h240q17 0 28.5-11.5T640-440q0-17-11.5-28.5T600-480H360q-17 0-28.5 11.5T320-440q0 17 11.5 28.5T360-400ZM240-80q-33 0-56.5-23.5T160-160v-640q0-33 23.5-56.5T240-880h287q16 0 30.5 6t25.5 17l194 194q11 11 17 25.5t6 30.5v447q0 33-23.5 56.5T720-80H240Zm280-560v-160H240v640h480v-440H560q-17 0-28.5-11.5T520-640ZM240-800v200-200 640-640Z"/></svg>';
    // Not in the mockups
    // Material Symbols Rounded "arrow_drop_down": after a course name, turned to the right when the course is collapsed
    const TRIANGLE_ICON = '<svg class="icon course-triangle" viewBox="0 -960 960 960" aria-hidden="true"><path d="M459-381 314-526q-3-3-4.5-6.5T308-540q0-8 5.5-14t14.5-6h304q9 0 14.5 6t5.5 14q0 2-6 14L501-381q-5 5-10 7t-11 2q-6 0-11-2t-10-7Z"/></svg>';
    // Material Symbols "warning" (outlined)
    const WARNING_ICON_ROUNDED = '<svg class="icon" viewBox="0 -960 960 960" aria-hidden="true"><path d="M109-120q-11 0-20-5.5T75-140q-5-9-5.5-19.5T75-180l370-640q6-10 15.5-15t19.5-5q10 0 19.5 5t15.5 15l370 640q6 10 5.5 20.5T885-140q-5 9-14 14.5t-20 5.5H109Zm69-80h604L480-720 178-200Zm330.5-51.5Q520-263 520-280t-11.5-28.5Q497-320 480-320t-28.5 11.5Q440-297 440-280t11.5 28.5Q463-240 480-240t28.5-11.5Zm0-120Q520-383 520-400v-120q0-17-11.5-28.5T480-560q-17 0-28.5 11.5T440-520v120q0 17 11.5 28.5T480-360q17 0 28.5-11.5ZM480-460Z"/></svg>';   // Material Symbols Rounded "warning"
    const WARNING_ICON = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.73,21q-0.27,0-0.5-0.14T1.88,20.5T1.74,20.01T1.88,19.5l9.25-16q0.15-0.25 0.39-0.38T12,3t0.49,0.13T12.88,3.5l9.25,16q0.15,0.25 0.14,0.51T22.13,20.5t-0.35,0.36T21.28,21H2.73Zm1.73-2h15.1L12,6L4.45,19Zm8.26-1.29Q13,17.43 13,17t-0.29-0.71T12,16t-0.71,0.29T11,17t0.29,0.71T12,18t0.71-0.29Zm0-3Q13,14.43 13,14V11q0-0.43-0.29-0.71T12,10t-0.71,0.29T11,11v3q0,0.42 0.29,0.71T12,15t0.71-0.29ZM12,12.5Z"/></svg>';

    function answersUrl(assignmentId, exerciseId, questionId) {
        const params = new URLSearchParams({assignment: assignmentId});
        if (exerciseId !== undefined) params.set("exercise", exerciseId);
        if (questionId !== undefined) params.set("question", questionId);
        return "/answers?" + params.toString();
    }

    function viewAnswersLink(url, size, label) {
        const link = el("a", "pill-button view-button " + size, "View answers");
        link.append(svg(CHEVRON_ICON));
        link.href = url;
        link.setAttribute("aria-label", "View answers of " + label);
        return link;
    }

    // Number of flagged students of an assignment; a click shows them. Nothing when there are none.
    function flagBadge(count, size, scope) {
        if (!count) return null;
        const badge = el("button", "flag-badge " + size);
        badge.type = "button";
        badge.title = count + (count === 1 ? " flagged student" : " flagged students") + ": show them";
        badge.setAttribute("aria-label", badge.title + " of " + scope.label);
        badge.append(svg(FLAGGED_STUDENT_ICON), document.createTextNode(String(count)));
        badge.addEventListener("click", function () { showFlags(scope, count); });
        return badge;
    }

    // A round flag and "×2" after a question or subquestion (as in the flag list): its number of
    // flagged answers. Nothing when none.
    function flagCount(count) {
        if (!count) return null;
        const text = el("span", "flag-tally tree-flags");
        text.title = count + (count === 1 ? " flagged answer" : " flagged answers") + " here";
        text.append(flagDot(), el("span", "flag-tally-count", "×" + count));
        return text;
    }

    function flagDot() {
        const dot = el("span", "flag-dot");
        dot.append(svg(FLAG_ICON));
        return dot;
    }

    // "2 flagged students (3 flags in total)"
    function flagTotals(students, flags) {
        const nodes = [el("b", "", students + (students === 1 ? " flagged student" : " flagged students"))];
        if (flags != null) nodes.push(" (" + flags + (flags === 1 ? " flag" : " flags") + " in total)");
        return nodes;
    }

    // Shows or hides `node` (the assignments of a course, the parts of an assignment or exercise) by sliding
    // it down from / up into the row above it. The rows below move along. done(open) is called once it is
    // fully shown or hidden. Clicking again while it slides turns it around. along(timing, open), when
    // given, starts animations of other elements that should run in step (they are turned around and
    // removed along with this one).
    const reducedMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : {matches: false};

    function slide(node, open, done, along) {
        const running = node._slide;
        if (running) {
            if (running.open !== open) {
                running.open = open;
                running.animation.reverse();
                running.along.forEach(function (a) { a.reverse(); });
            }
            return;
        }
        if (node.hidden === !open) {
            if (done) done(open);
            return;
        }
        node.hidden = false;
        const height = node.getBoundingClientRect().height;
        if (reducedMotion.matches || !node.animate || height === 0) {
            node.hidden = !open;
            if (done) done(open);
            return;
        }
        const marginBottom = parseFloat(getComputedStyle(node).marginBottom) || 0;
        // hidden: moved up by its own height and cut off at the top of where it belongs, while a negative
        // margin pulls the rows below it up; the sides and bottom are not cut, for the shadows of cards.
        // It is moved with `top`, not `transform`: a transform may be animated by the graphics card ahead of
        // the cut-off, which then showed it over the title above for a frame.
        const hidden = {
            top: (-height) + "px",
            marginBottom: (marginBottom - height) + "px",
            clipPath: "inset(" + height + "px -40px -40px -40px)",
        };
        const shown = {top: "0px", marginBottom: marginBottom + "px", clipPath: "inset(0px -40px -40px -40px)"};
        const timing = {
            duration: Math.round(Math.min(380, 170 + height * 0.2)),
            easing: "cubic-bezier(.25, .8, .35, 1)",
            fill: "forwards",
        };
        node.style.position = "relative";
        const animation = node.animate(open ? [hidden, shown] : [shown, hidden], timing);
        const state = node._slide = {animation: animation, open: open, along: along ? along(timing, open) : []};
        animation.onfinish = function () {
            node._slide = null;
            node.hidden = !state.open;
            if (done) done(state.open);
            animation.cancel();
            node.style.position = "";
            state.along.forEach(function (a) { a.cancel(); });
        };
    }

    function toggleButton(key, label, small, onChange) {
        const button = el("button", "toggle" + (small ? " small" : ""));
        button.type = "button";
        button.setAttribute("aria-label", "Show or hide the parts of " + label);
        button.setAttribute("aria-expanded", String(expanded.has(key)));
        button.append(svg(CHEVRON_ICON));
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

    // Ans gives the year a course starts in ("2025"); show it as the academic year "25/26"
    function academicYear(year) {
        const text = String(year || "").trim();
        const m = text.match(/^(\d{4})(?:\s*[-/]\s*\d{2,4})?$/);
        if (!m) return text;
        const start = Number(m[1]);
        return String(start % 100).padStart(2, "0") + "/" + String((start + 1) % 100).padStart(2, "0");
    }

    // "2IHA10 Formal Algorithm Analysis for Premaster 25/26"
    function courseLabel(course) {
        const year = academicYear(course.year);
        const parts = [course.code, course.name].filter(Boolean);
        if (parts.length === 0) return year ? "Course " + year : "Unknown course";
        // some course names already end with their year
        if (year && !(course.name || "").includes(year) && !(course.name || "").includes(String(course.year))) {
            parts.push(year);
        }
        return parts.join(" ");
    }

    // ---------------------------------------------------------------- order (set in the settings)

    const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: "base"});

    function currentSettings() {
        return (window.appSettings && window.appSettings.get()) || {};
    }

    function compareTimes(a, b) {
        return a < b ? -1 : (a > b ? 1 : 0);
    }

    // The courses and the assignments in them, ordered as set in the settings (new arrays)
    function sortCourses(courses) {
        const settings = currentSettings();
        const courseSort = settings.course_sort || "first_added_desc";
        const assignmentSort = settings.assignment_sort || "name_asc";

        function compareAssignments(a, b) {
            switch (assignmentSort) {
                case "name_desc": return collator.compare(b.name, a.name) || compareTimes(b.added_at, a.added_at);
                case "added_desc": return compareTimes(b.added_at, a.added_at) || collator.compare(a.name, b.name);
                case "added_asc": return compareTimes(a.added_at, b.added_at) || collator.compare(a.name, b.name);
                default: return collator.compare(a.name, b.name) || compareTimes(b.added_at, a.added_at);
            }
        }

        function compareCourses(a, b) {
            const byName = collator.compare(courseLabel(a), courseLabel(b));
            switch (courseSort) {
                case "name_asc": return byName;
                case "name_desc": return -byName;
                case "first_added_asc": return compareTimes(a.first_added_at, b.first_added_at) || byName;
                case "last_added_desc": return compareTimes(b.last_added_at, a.last_added_at) || byName;
                case "last_added_asc": return compareTimes(a.last_added_at, b.last_added_at) || byName;
                default: return compareTimes(b.first_added_at, a.first_added_at) || byName;
            }
        }

        return courses.map(function (course) {
            return Object.assign({}, course, {assignments: course.assignments.slice().sort(compareAssignments)});
        }).sort(compareCourses);
    }

    window.appSortCourses = sortCourses;   // the reminder pop-up lists the courses in the same order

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
        const name = el("span", "tree-name", label);
        // "Question a" .. "Question f": the letters get the same width, so the View answers buttons line up
        if (exercise.questionLetters) {
            name.replaceChildren("Question ", el("span", "question-letter", question.name));
            name.style.setProperty("--letters", exercise.questionLetters);
        }
        row.append(name,
            viewAnswersLink(answersUrl(assignment.id, exercise.id, question.id), "small", label));
        const flags = flagCount(question.n_flags);
        if (flags) row.append(flags);
        item.append(row);
        return item;
    }

    function renderExercise(assignment, exercise) {
        const item = el("li");
        const row = el("div", "tree-row");
        const key = "e:" + assignment.id + "/" + exercise.id;
        // An exercise with a single question has nothing to expand: its "View answers" covers it.
        const hasChildren = exercise.questions.length > 1;
        // when all its questions are called "Question <letter(s)>": the longest number of letters
        const lettered = exercise.questions.every(function (q) { return questionLabel(q.name) === "Question " + q.name; });
        exercise.questionLetters = lettered
            ? Math.max.apply(null, exercise.questions.map(function (q) { return q.name.length; })) : 0;

        const label = el("span", "tree-label");
        let children = null;
        if (hasChildren) {
            item.classList.add("has-children");
            children = el("ul");
            children.hidden = !expanded.has(key);
            exercise.questions.forEach(function (q) { children.append(renderQuestion(assignment, exercise, q)); });
            label.append(toggleButton(key, exercise.name, true, function (open) { slide(children, open); }));
        }
        const name = el("span", "tree-name", exercise.name);
        // clicking the name opens or closes it too
        if (hasChildren) name.addEventListener("click", function () { label.querySelector(".toggle").click(); });
        label.append(name);

        row.append(label,
            viewAnswersLink(answersUrl(assignment.id, exercise.id), "small", exercise.name));
        const flags = flagCount(exercise.n_flags);
        if (flags) row.append(flags);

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
        const bin = el("button", "icon-button delete-button");
        bin.type = "button";
        bin.title = "Delete this assignment";
        bin.setAttribute("aria-label", "Delete " + assignment.name);
        bin.append(svg(BIN_ICON));
        bin.addEventListener("click", function () { askDelete(assignment); });

        // left to right: delete, flags, view answers
        actions.append(bin);
        const badge = flagBadge(assignment.n_flagged_students, "large", {assignment: assignment.id, label: assignment.name});
        if (badge) actions.append(badge);
        actions.append(viewAnswersLink(answersUrl(assignment.id), "large", assignment.name));

        const toggle = toggleButton(key, assignment.name, false, function (open) {
            if (open) card.classList.add("open");   // the line under the header: right away when opening,
            slide(tree, open, function (nowOpen) { card.classList.toggle("open", nowOpen); });   // at the end when closing
        });
        // clicking the name opens or closes the assignment too
        name.addEventListener("click", function () { toggle.click(); });
        header.append(toggle, name, actions);

        card.append(header, tree);
        return card;
    }

    // An assignment whose last fetch did not finish: no answers or flags to open, only delete or "Incomplete"
    function renderIncomplete(assignment) {
        const card = el("section", "card assignment incomplete");
        card.dataset.assignmentId = assignment.id;
        const header = el("div", "assignment-header");

        const name = el("h3", "assignment-name", assignment.name);
        name.title = "Ans id " + assignment.id;

        const actions = el("div", "assignment-actions");
        const bin = el("button", "icon-button delete-button");
        bin.type = "button";
        bin.title = "Delete this assignment";
        bin.setAttribute("aria-label", "Delete " + assignment.name);
        bin.append(svg(BIN_ICON));
        bin.addEventListener("click", function () { askDelete(assignment); });

        const button = el("button", "incomplete-button");
        button.type = "button";
        button.title = assignment.incomplete_stage === "compute"
            ? "The edit distances were not all computed: click to resume"
            : "Not all answers were fetched from Ans: click to resume";
        button.setAttribute("aria-label", "Incomplete: " + assignment.name);
        button.append(svg(WARNING_ICON_ROUNDED), document.createTextNode("Incomplete"));
        button.addEventListener("click", function () { showIncomplete(assignment); });

        actions.append(bin, button);
        header.append(name, actions);
        card.append(header);
        return card;
    }

    // Splits the courses into incomplete and loaded assignments (both keep the course groups)
    function splitCourses(courses, incomplete) {
        return courses.map(function (course) {
            return Object.assign({}, course, {
                assignments: course.assignments.filter(function (a) { return !!a.incomplete === incomplete; }),
            });
        }).filter(function (course) { return course.assignments.length > 0; });
    }

    function renderIncompleteList(courses) {
        incompleteList.replaceChildren();
        courses.forEach(function (course) {
            const group = el("section", "course-group");
            group.append(el("h2", "course-title", courseLabel(course)));
            course.assignments.forEach(function (a) { group.append(renderIncomplete(a)); });
            incompleteList.append(group);
        });
        incompleteSection.hidden = courses.length === 0;
    }

    // A collapsed course has a smaller gap below it. While its assignments slide, the gap changes along with
    // them, so the courses below move smoothly into place: from the gap below the assignments of an open
    // course to the gap below the title of a collapsed one (the title's own margin is still there while the
    // assignments are shown).
    function slideCourseGap(group, open, timing) {
        const title = group.querySelector(".course-title");
        const wasCollapsed = group.classList.contains("is-collapsed");
        group.classList.remove("is-collapsed");
        const openGap = parseFloat(getComputedStyle(group).marginBottom) || 0;
        group.classList.add("is-collapsed");
        const collapsedGap = parseFloat(getComputedStyle(group).marginBottom) || 0;
        group.classList.toggle("is-collapsed", wasCollapsed);
        const titleGap = title ? parseFloat(getComputedStyle(title).marginBottom) || 0 : 0;
        const opened = {marginBottom: openGap + "px"};
        const closed = {marginBottom: (collapsedGap - titleGap) + "px"};
        return group.animate(open ? [closed, opened] : [opened, closed], timing);
    }

    // A course with its assignments; a click on the course name (or its triangle) hides or shows them
    function renderCourse(course) {
        const group = el("section", "course-group");
        const items = el("div", "course-assignments");
        const open = !collapsedCourses.has(course.key);
        items.hidden = !open;
        group.classList.toggle("is-collapsed", !open);

        const title = el("h2", "course-title");
        const button = el("button", "course-toggle");
        button.type = "button";
        button.setAttribute("aria-expanded", String(open));
        button.title = "Show or hide the assignments of this course";
        button.append(el("span", "course-name", courseLabel(course)), svg(TRIANGLE_ICON));
        button.addEventListener("click", function () {
            const nowOpen = button.getAttribute("aria-expanded") !== "true";
            button.setAttribute("aria-expanded", String(nowOpen));
            slide(items, nowOpen, function (open) { group.classList.toggle("is-collapsed", !open); },
                function (timing, open) { return [slideCourseGap(group, open, timing)]; });
            if (nowOpen) collapsedCourses.delete(course.key); else collapsedCourses.add(course.key);
            saveCollapsedCourses();
        });
        title.append(button);

        course.assignments.forEach(function (a) { items.append(renderAssignment(a)); });
        group.append(title, items);
        return group;
    }

    function render(data) {
        lastData = data;
        list.replaceChildren();
        const allCourses = sortCourses((data && data.courses) || []);
        renderIncompleteList(splitCourses(allCourses, true));
        const courses = splitCourses(allCourses, false);

        if (courses.length === 0) {
            const empty = el("p", "status-message empty-message",
                "No assignments loaded yet. Use the Add button to fetch one from Ans.");
            empty.hidden = retrievalList.querySelector(".retrieval-card") !== null;
            list.append(empty);
            return;
        }

        courses.forEach(function (course) { list.append(renderCourse(course)); });
    }

    // A different order chosen in the settings: show it right away
    document.addEventListener("settingschange", function (event) {
        const changes = event.detail.changes || {};
        if (lastData && ("course_sort" in changes || "assignment_sort" in changes)) {
            render(lastData);
        }
    });

    // Assignments deleted elsewhere on the page (the reminder to delete old data): reload the list
    document.addEventListener("assignmentschange", function (event) {
        const ids = (event.detail && event.detail.deleted) || [];
        if (ids.length) {
            expanded.forEach(function (k) {
                if (ids.some(function (id) { return k === "a:" + id || k.startsWith("e:" + id + "/"); })) expanded.delete(k);
            });
            saveExpanded();
        }
        load();
    });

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
            renderRetrievals(data.retrievals || []);
            render(data);
            highlightFinished();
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
        deleteConfirm.classList.remove("is-busy");
        deleteConfirm.textContent = "Delete";
        deleteDialog.showModal();
    }

    deleteConfirm.addEventListener("click", async function () {
        if (!pendingDelete) return;
        const assignment = pendingDelete;
        deleteConfirm.disabled = true;
        // a spinner in the button while it is deleted (stopping a paused download can take a moment)
        const spinner = svg(SPINNER_ICON);
        spinner.classList.add("button-spinner");
        deleteConfirm.replaceChildren(spinner, document.createTextNode("Deleting…"));
        deleteConfirm.classList.add("is-busy");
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
            deleteConfirm.classList.remove("is-busy");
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

    // The answers of one student, or all flagged answers, of the assignment in the pop-up
    function studentAnswersUrl(student) {
        const params = new URLSearchParams({assignment: flagsShown ? flagsShown.assignment : ""});
        if (student.user_id != null) params.set("user", student.user_id);
        else params.set("result", student.result_id);
        return "/answers?" + params.toString();
    }

    // student id, a flag and "×2" | View answers | Open in ANS
    function renderFlaggedStudent(student) {
        const item = el("li", "fd-row");

        const who = el("span", "fd-user");
        who.append(svg(PERSON_ICON), el("span", "fd-id", student.user_id != null ? String(student.user_id) : "Unknown student"));
        const flags = el("span", "flag-tally fd-flags");
        flags.title = student.n_flags + (student.n_flags === 1 ? " flagged answer" : " flagged answers");
        flags.append(flagDot(), el("span", "flag-tally-count", "×" + student.n_flags));
        who.append(flags);

        let view;
        if (student.user_id != null || student.result_id != null) {
            view = el("a", "pill-button small view-button fd-view-button", "View answers");
            view.href = studentAnswersUrl(student);
            view.title = "View only the answers by this student";
        } else {
            view = el("button", "pill-button small view-button fd-view-button", "View answers");
            view.type = "button";
            view.disabled = true;
            view.title = "It is not known which student this is";
        }
        view.append(svg(CHEVRON_ICON));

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

        const report = el("button", "pill-button small fd-report-button");
        report.type = "button";
        report.append(svg(REPORT_ICON), document.createTextNode("Generate report"));
        if (student.user_id != null || student.result_id != null) {
            report.title = "Make a PDF report of this student's flagged answers";
            report.addEventListener("click", function () { openReportDialog(student); });
        } else {
            report.disabled = true;
            report.title = "It is not known which student this is";
        }

        item.append(who, view, open, report);
        return item;
    }

    async function showFlags(scope, expected) {
        const request = ++flagsRequest;
        flagsShown = null;
        // the assignment as the title; below it the numbers of flagged students and flags
        flagsTitle.textContent = scope.title || scope.label;
        flagsScopeName.replaceChildren(...flagTotals(expected, null));
        flagsScopeSub.textContent = scope.subtitle || "";
        flagsScopeSub.hidden = !scope.subtitle;
        flagsList.replaceChildren();
        flagsOpenAll.disabled = true;
        flagsOpenAll.hidden = expected <= 1;
        flagsFlaggedAnswers.href = "/answers?" + new URLSearchParams({assignment: scope.assignment, flagged: 1});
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
            flagsShown = {students: students, expected: expected, actual: students.length, assignment: scope.assignment};
            flagsScopeName.replaceChildren(...flagTotals(students.length, data.n_flags));
            flagsList.replaceChildren(...students.map(renderFlaggedStudent));
            flagsOpenAll.disabled = !students.some(function (s) { return s.result_id != null; });
            // with a single flagged student, its own "Open in ANS" is enough
            flagsOpenAll.hidden = students.length <= 1;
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
            showFlagsStatus("Your browser is preventing this page from opening multiple tabs at once. " +
                "Allow pop-ups for this page to open them.", "warning");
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

    // ---------------------------------------------------------------- report of one flagged student

    const reportDialog = document.getElementById("report-dialog");
    const reportForm = document.getElementById("report-form");
    const reportStudentId = document.getElementById("rd-student-id");
    const reportPledge = document.getElementById("rd-pledge");
    const reportPledgeNote = document.getElementById("rd-pledge-note");
    const reportPledgeError = document.getElementById("rd-pledge-error");
    const reportRemember = document.getElementById("rd-remember");
    const reportKeyField = document.getElementById("rd-key-field");
    const reportKey = document.getElementById("rd-api-key");
    const reportKeyError = document.getElementById("rd-api-key-error");
    const reportKeyReveal = document.getElementById("rd-api-key-reveal");
    const reportStatus = document.getElementById("rd-status");
    const reportSubmit = document.getElementById("rd-submit");

    document.querySelector("#report-dialog .rd-student").prepend(svg(PERSON_ICON));

    let reportFor = null;      // {student, assignment}: the student of the open report pop-up
    let reportOpenCount = 0;   // the remembered pledge is only filled into the pop-up it was asked for
    let reportBusy = false;
    let reportPrefilled = "";  // the remembered pledge that was filled in for another assignment

    // Under the pledge box when it was filled in with a pledge saved for another assignment (see pledges.py)
    const PLEDGE_NOTES = {
        same_course: "This pledge was saved for another assignment of the same course. " +
            "Change or remove it if this assignment has a different one.",
        other_iteration: "This pledge was saved for an assignment in a different iteration of the same course. " +
            "Change or remove it if this assignment has a different one.",
        other_course: "This pledge was saved for an assignment of a different course. " +
            "Change or remove it if this assignment has a different one.",
    };

    function showReportStatus(message, kind) {
        reportStatus.replaceChildren();
        if (kind === "warning") reportStatus.append(svg(WARNING_ICON));
        reportStatus.append(el("span", "", message || ""));
        reportStatus.hidden = !message;
        reportStatus.classList.toggle("error", kind === "error");
        reportStatus.classList.toggle("warning", kind === "warning");
    }

    function setReportKeyError(message) {
        reportKeyError.textContent = message || "";
        reportKeyError.hidden = !message;
        reportKey.classList.toggle("invalid", !!message);
        if (message) reportKey.setAttribute("aria-invalid", "true"); else reportKey.removeAttribute("aria-invalid");
    }

    function setReportPledgeError(message) {
        reportPledgeError.textContent = message || "";
        reportPledgeError.hidden = !message;
        reportPledge.classList.toggle("invalid", !!message);
    }

    function setReportKeyVisible(visible) {
        reportKey.type = visible ? "text" : "password";
        reportKeyReveal.setAttribute("aria-pressed", String(visible));
        const label = visible ? "Hide the API key" : "Show the API key";
        reportKeyReveal.title = label;
        reportKeyReveal.querySelector(".visually-hidden").textContent = label;
    }
    reportKeyReveal.addEventListener("click", function () {
        setReportKeyVisible(reportKey.type === "password");
        reportKey.focus();
    });

    function setReportBusy(busy) {
        reportBusy = busy;
        reportSubmit.disabled = busy;
        reportSubmit.classList.toggle("is-busy", busy);
        if (busy) {
            const spinner = svg(SPINNER_ICON);
            spinner.classList.add("button-spinner");
            reportSubmit.replaceChildren(spinner, document.createTextNode("Generating report…"));
        } else {
            reportSubmit.replaceChildren(document.createTextNode("Generate report"));
        }
    }

    function openReportDialog(student) {
        if (!flagsShown) return;
        reportFor = {student: student, assignment: flagsShown.assignment};
        reportStudentId.textContent = student.user_id != null ? String(student.user_id) : "result " + student.result_id;
        reportPledge.value = "";
        reportPrefilled = "";
        reportPledgeNote.hidden = true;
        reportRemember.checked = false;
        reportKey.value = "";
        setReportKeyVisible(false);
        reportKeyField.hidden = true;
        setReportKeyError(null);
        setReportPledgeError(null);
        showReportStatus(null);
        setReportBusy(false);
        reportDialog.showModal();
        reportPledge.focus();

        // the remembered pledge (of this assignment, or else the last one), and whether a key is remembered
        const opened = ++reportOpenCount;
        fetch("/api/reports/pledge?" + new URLSearchParams({assignment: reportFor.assignment}), {cache: "no-store"})
            .then(function (response) { return response.ok ? response.json() : null; })
            .then(function (data) {
                if (!data || opened !== reportOpenCount || !reportDialog.open) return;
                reportKeyField.hidden = !!data.has_api_key;
                if (data.pledge && !reportPledge.value) {
                    reportPledge.value = data.pledge;
                    reportRemember.checked = true;
                    const note = PLEDGE_NOTES[data.source];
                    if (note) {
                        reportPrefilled = data.pledge;
                        reportPledgeNote.textContent = note;
                        reportPledgeNote.hidden = false;
                    }
                }
            })
            .catch(function () { /* the pop-up still works: the server says when it needs a key */ });
    }

    reportPledge.addEventListener("input", function () {
        reportPledgeNote.hidden = !reportPrefilled || reportPledge.value !== reportPrefilled;
        setReportPledgeError(null);
    });

    // The name of the downloaded file, from the server's Content-Disposition header
    function downloadName(response) {
        const header = response.headers.get("Content-Disposition") || "";
        const utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
        if (utf8) {
            try { return decodeURIComponent(utf8[1]); } catch (e) { /* use the plain one */ }
        }
        const plain = header.match(/filename="([^"]+)"/i);
        return plain ? plain[1] : "Report.pdf";
    }

    reportForm.addEventListener("submit", async function (event) {
        event.preventDefault();
        if (reportBusy || !reportFor) return;
        setReportKeyError(null);
        setReportPledgeError(null);
        showReportStatus(null);

        const apiKey = reportKey.value.trim();
        if (!reportKeyField.hidden && !apiKey) {
            setReportKeyError("Fill in your Ans API key.");
            reportKey.focus();
            return;
        }

        const request = reportFor;
        setReportBusy(true);
        try {
            const response = await fetch("/api/reports", {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify({
                    assignment_id: request.assignment,
                    user_id: request.student.user_id,
                    result_id: request.student.result_id,
                    pledge: reportPledge.value,
                    remember_pledge: reportRemember.checked,
                    api_key: apiKey || undefined,
                }),
            });
            if (request !== reportFor || !reportDialog.open) return;   // closed meanwhile

            if (!response.ok) {
                const data = await response.json().catch(function () { return null; });
                const message = (data && data.error) || ("The server answered " + response.status + ".");
                if (data && data.field === "api_key") {
                    reportKeyField.hidden = false;
                    setReportKeyError(message);
                    reportKey.focus();
                } else if (data && data.field === "pledge") {
                    setReportPledgeError(message);
                    reportPledge.focus();
                } else {
                    showReportStatus("Could not generate the report: " + message, "error");
                }
                return;
            }

            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = downloadName(response);
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 60000);

            const warning = response.headers.get("X-Report-Warning");
            if (warning) {
                // the report was made, but without the name or number: say so instead of closing
                showReportStatus("The report was downloaded. " + warning, "warning");
                reportKeyField.hidden = false;
                return;
            }
            reportDialog.close();
        } catch (e) {
            if (request === reportFor) showReportStatus("Could not generate the report (" + e.message + ").", "error");
        } finally {
            if (request === reportFor) setReportBusy(false);
        }
    });

    document.getElementById("report-dialog-close").addEventListener("click", function () { reportDialog.close(); });
    reportDialog.addEventListener("click", function (event) {
        if (event.target !== reportDialog) return;
        const box = reportDialog.getBoundingClientRect();
        const inside = event.clientX >= box.left && event.clientX <= box.right &&
            event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) reportDialog.close();
    });
    reportDialog.addEventListener("close", function () {
        reportFor = null;
        reportOpenCount += 1;
        setReportBusy(false);
    });

    // Coming back to this page with the browser's Back button can show a stored copy: refresh the badges.
    window.addEventListener("pageshow", function (event) {
        if (event.persisted) load();
    });

    // ---------------------------------------------------------------- assignments being fetched

    const POLL_MS = 1500;
    const SPIN_MS = 1000;           // one turn of the spinner (animation: spin 1s in app.css)
    const SLIDE_MS = 1400;          // one pass of the moving progress bar (animation: slide 1.4s in app.css)
    const PAUSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 5.5v13M15.5 5.5v13" stroke="currentColor" ' +
        'stroke-width="3.4" stroke-linecap="round"/></svg>';
    const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 5.6v12.8q0 1.1 1 .6l10-6.4q.8-.6 0-1.2' +
        'l-10-6.4q-1-.5-1 .6z" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    const SPINNER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" ' +
        'stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-dasharray="42 100"/></svg>';
    const ERROR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" ' +
        'stroke="currentColor" stroke-width="2"/><path d="M12 7v6M12 16.5v.3" stroke="currentColor" stroke-width="2.2" ' +
        'stroke-linecap="round"/></svg>';

    let pollTimer = null;
    let running = new Set();        // assignment ids that were being fetched at the last update
    let highlightAfterLoad = [];    // assignments that just finished: briefly highlighted after the reload

    function formatElapsed(seconds) {
        seconds = Math.max(0, Math.round(seconds || 0));
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        return m + ":" + String(s).padStart(2, "0");
    }

    // The cards are only updated every POLL_MS; their timers count on by themselves every second.
    const timerStarts = new Map();   // assignment id -> when its fetching started (Date.now() time)
    function tickTimers() {
        retrievalList.querySelectorAll(".retrieval-time[data-started-at]").forEach(function (time) {
            const text = formatElapsed(Math.floor((Date.now() - Number(time.dataset.startedAt)) / 1000));
            if (time.textContent !== text) time.textContent = text;
        });
    }
    setInterval(tickTimers, 200);

    function countText(done, total) {
        return Math.min(done, total) + " of " + total + (total === 1 ? " student" : " students");
    }

    function phaseText(r) {
        switch (r.phase) {
            case "questions": return "Looking up the questions…";
            case "answers":
                return r.students_total ? "Fetching answers: " + countText(r.students_fetched, r.students_total)
                    : "Fetching answers…";
            case "names": return "Fetching assignment names…";
            case "computing":
                return r.students_total ? "Computing edit distances: " + countText(r.students_computed, r.students_total)
                    : "Computing edit distances…";
            default: return "Starting…";
        }
    }

    function detailText(r) {
        if (r.pausing) return "Pausing… (finishing the current step first)";
        if (r.paused) return "Paused · " + phaseText(r);
        return phaseText(r);
    }

    async function dismissRetrieval(assignmentId) {
        try {
            await fetch("/api/retrievals/" + encodeURIComponent(assignmentId), {method: "DELETE"});
        } catch (e) {
            // not important: the card comes back on the next reload and can be dismissed again
        }
        const card = retrievalList.querySelector('[data-retrieval-id="' + assignmentId + '"]');
        if (card) card.remove();
        updateRetrievalGroup();
    }

    // Pause or continue loading an assignment (the button under the spinner)
    async function togglePause(card, r) {
        const button = card.querySelector(".retrieval-toggle");
        if (button.disabled || card.classList.contains("is-pausing")) return;
        button.disabled = true;
        try {
            const response = await fetch("/api/retrievals/" + encodeURIComponent(r.assignment_id) + "/" +
                (card.classList.contains("is-paused") ? "resume" : "pause"), {method: "POST"});
            const data = await response.json().catch(function () { return null; });
            if (response.ok && data && data.retrieval && card.isConnected) updateRetrieval(card, data.retrieval);
        } catch (e) {
            // the next update shows how it is
        } finally {
            button.disabled = false;
        }
        clearTimeout(pollTimer);
        pollTimer = setTimeout(poll, 300);
    }

    // What decides how a card is built; anything else is updated in place (see updateRetrieval)
    function retrievalShape(r) {
        return r.state === "running" ? "running" : r.state + "|" + (r.message || "");
    }

    // A card of an assignment that is being loaded: [spinner] name [Paused] [bin] time / [play/pause] bar + text.
    // Built once and then updated in place, so its animations and the buttons under the mouse are not replaced
    // every update.
    function buildRunningCard(r) {
        const card = el("section", "card retrieval-card is-running");
        card.dataset.retrievalId = r.assignment_id;

        const icon = svg(SPINNER_ICON);
        icon.classList.add("retrieval-icon");
        // Start the spinning where a spinner that never stopped would be (see also syncAnimations()).
        icon.style.animationDelay = -(performance.now() % SPIN_MS) + "ms";

        const header = el("div", "retrieval-header");
        const title = el("h3", "assignment-name retrieval-name");
        title.append(el("span", "retrieval-verb"), document.createTextNode(r.name));
        title.title = "Ans id " + r.assignment_id;

        const tag = el("span", "paused-tag");
        tag.append(svg(PAUSE_ICON), document.createTextNode("Paused"));

        const bin = el("button", "icon-button delete-button retrieval-delete");
        bin.type = "button";
        bin.title = "Stop loading and delete this assignment";
        bin.setAttribute("aria-label", "Stop loading and delete " + r.name);
        bin.append(svg(BIN_ICON));
        bin.addEventListener("click", function () { askDelete({id: r.assignment_id, name: r.name}); });

        const time = el("span", "retrieval-time");
        // name and "Paused" on the left, the bin and the timer on the right
        header.append(title, tag, el("span", "retrieval-spacer"), bin, time);

        const toggle = el("button", "retrieval-toggle");
        toggle.type = "button";
        toggle.addEventListener("click", function () { togglePause(card, r); });

        const bar = el("div", "progress");
        bar.setAttribute("role", "progressbar");
        bar.setAttribute("aria-label", "Progress of " + r.name);
        const fill = el("div", "progress-fill");
        // like the spinner: the moving bar continues where it would have been
        fill.style.animationDelay = -(performance.now() % SLIDE_MS) + "ms";
        bar.append(fill);

        const detail = el("p", "retrieval-detail");
        card.append(icon, header, toggle, bar, detail);
        updateRetrieval(card, r);
        return card;
    }

    // Running: spinner + pause button. Pausing (a request or computation still finishing): grey spinner +
    // greyed-out pause button. Paused: no spinner, a play button, "Paused" next to the name and a bin.
    function updateRetrieval(card, r) {
        const pausing = !!(r.paused && r.pausing);
        const paused = !!r.paused && !pausing;
        card.classList.toggle("is-paused", paused);
        card.classList.toggle("is-pausing", pausing);

        const verb = r.kind === "compute" ? "Computing " : (r.resume ? "Resuming " : (r.overwrite ? "Re-fetching " : "Adding "));
        const verbEl = card.querySelector(".retrieval-verb");
        if (verbEl.textContent !== verb) verbEl.textContent = verb;
        card.querySelector(".paused-tag").hidden = !paused;
        card.querySelector(".retrieval-delete").hidden = !paused;

        // The timer counts on by itself every second while it runs (tickTimers); it stands still while paused.
        const time = card.querySelector(".retrieval-time");
        if (r.paused) {
            timerStarts.delete(r.assignment_id);   // after continuing, the start moves on by the paused time
            delete time.dataset.startedAt;
            time.textContent = formatElapsed(Math.floor(r.elapsed || 0));
        } else {
            // the earliest estimate of the start, so the timer never jumps back by the delay of an update
            const startedAt = Math.min(timerStarts.get(r.assignment_id) || Infinity, Date.now() - (r.elapsed || 0) * 1000);
            timerStarts.set(r.assignment_id, startedAt);
            time.dataset.startedAt = String(startedAt);
            time.textContent = formatElapsed(Math.floor((Date.now() - startedAt) / 1000));
        }

        const toggle = card.querySelector(".retrieval-toggle");
        const label = paused ? "Continue loading " + r.name : (pausing ? "Pausing " + r.name + "…" : "Pause loading " + r.name);
        if (toggle.getAttribute("aria-label") !== label) {
            toggle.replaceChildren(svg(paused ? PLAY_ICON : PAUSE_ICON));
            toggle.setAttribute("aria-label", label);
            toggle.title = paused ? "Continue" : (pausing ? "Pausing…" : "Pause");
        }
        if (pausing) toggle.setAttribute("aria-disabled", "true"); else toggle.removeAttribute("aria-disabled");

        const bar = card.querySelector(".progress");
        const fill = bar.querySelector(".progress-fill");
        const indeterminate = r.fraction === null || r.fraction === undefined;
        bar.classList.toggle("indeterminate", indeterminate);
        if (indeterminate) {
            fill.style.width = "";
            ["aria-valuemin", "aria-valuemax", "aria-valuenow"].forEach(function (a) { bar.removeAttribute(a); });
        } else {
            const pct = Math.round(r.fraction * 100);
            fill.style.width = pct + "%";
            bar.setAttribute("aria-valuemin", "0");
            bar.setAttribute("aria-valuemax", "100");
            bar.setAttribute("aria-valuenow", String(pct));
        }

        const detail = card.querySelector(".retrieval-detail");
        const text = detailText(r);
        if (detail.textContent !== text) detail.textContent = text;
    }

    // A card of a retrieval that finished with a message (an error, or a warning such as failed requests)
    function buildFinishedCard(r) {
        const card = el("section", "card retrieval-card");
        card.dataset.retrievalId = r.assignment_id;
        card.classList.add(r.state === "error" ? "is-error" : "is-done");

        const header = el("div", "retrieval-header");
        const icon = svg(r.state === "error" ? ERROR_ICON : WARNING_ICON);
        icon.classList.add("retrieval-icon");

        const title = el("h3", "assignment-name retrieval-name");
        title.append(document.createTextNode(r.name));
        title.title = "Ans id " + r.assignment_id;
        header.append(icon, title);

        const actions = el("div", "retrieval-actions");
        const detail = el("p", "retrieval-detail", r.message || (r.state === "error" ? "Fetching failed." : ""));

        if (r.warning === "failed_requests") {
            // Finished, but requests to Ans failed: look in the log, fetch it again, or ignore the warning
            const log = el("button", "pill-button small", "Open log");
            log.type = "button";
            log.title = "Open the log file of the program, which lists the requests that failed";
            log.addEventListener("click", async function () {
                log.disabled = true;
                try {
                    const response = await fetch("/api/log/open", {method: "POST"});
                    const data = await response.json().catch(function () { return null; });
                    if (!response.ok) throw new Error((data && data.error) || ("The server answered " + response.status + "."));
                } catch (e) {
                    detail.textContent = (r.message || "") + " " + e.message;
                } finally {
                    log.disabled = false;
                }
            });
            const refetch = el("button", "pill-button small", "Fetch again");
            refetch.type = "button";
            refetch.title = "Fetch the whole assignment from Ans again, from scratch";
            refetch.addEventListener("click", function () { openAddDialog(String(r.assignment_id), true); });
            const ignore = el("button", "pill-button small", "Ignore warning");
            ignore.type = "button";
            ignore.title = "Hide this warning (for example after checking in the log that nothing important is missing)";
            ignore.addEventListener("click", function () { dismissRetrieval(r.assignment_id); });
            actions.append(log, refetch, ignore);
            header.append(actions);
            card.append(header, detail);
            return card;
        }

        const ok = el("button", "pill-button small", r.state === "error" ? "Dismiss" : "OK");
        ok.type = "button";
        ok.addEventListener("click", function () { dismissRetrieval(r.assignment_id); });
        if (r.state === "error") {
            const retry = el("button", "pill-button small", "Try again");
            retry.type = "button";
            retry.addEventListener("click", function () {
                dismissRetrieval(r.assignment_id);
                openAddDialog(String(r.assignment_id));
            });
            actions.append(retry);
        }
        actions.append(ok);
        header.append(actions);
        card.append(header, detail);
        return card;
    }

    // Every spinner and moving bar runs as if it started when the page opened, so a new card continues
    // where the one it replaces was (exactly, where the browser supports it; else within a frame).
    function syncAnimations() {
        retrievalList.querySelectorAll(".is-running .retrieval-icon, .is-running .progress-fill").forEach(function (node) {
            if (!node.getAnimations) return;
            node.getAnimations().forEach(function (animation) {
                try {
                    animation.startTime = 0;
                    node.style.animationDelay = "";
                } catch (e) {
                    // keep the delay set when the card was built
                }
            });
        });
    }

    function updateRetrievalGroup() {
        const hasCards = retrievalList.querySelector(".retrieval-card") !== null;
        retrievalSection.hidden = !hasCards;
        const empty = list.querySelector(".empty-message");
        if (empty) empty.hidden = hasCards;
    }

    // Show the retrievals; reloads the tree when one finished, and polls while any is running.
    // Cards that are already shown are updated in place (rebuilding them restarted their animations).
    function renderRetrievals(retrievals) {
        // Done without anything to say: the assignment itself now shows up in the list.
        const shown = retrievals.filter(function (r) { return r.state === "running" || r.message; });

        const existing = new Map();
        retrievalList.querySelectorAll(".retrieval-card").forEach(function (card) {
            existing.set(card.dataset.retrievalId, card);
        });
        const cards = shown.map(function (r) {
            const id = String(r.assignment_id);
            let card = existing.get(id);
            const shape = retrievalShape(r);
            if (card && card.dataset.shape === shape) {
                if (r.state === "running") updateRetrieval(card, r);
            } else {
                card = r.state === "running" ? buildRunningCard(r) : buildFinishedCard(r);
                card.dataset.shape = shape;
            }
            existing.delete(id);
            return card;
        });
        existing.forEach(function (card) { card.remove(); });
        // put them in order, only moving cards that are out of place (moving one restarts its animations)
        cards.forEach(function (card, i) {
            if (retrievalList.children[i] !== card) retrievalList.insertBefore(card, retrievalList.children[i] || null);
        });
        updateRetrievalGroup();
        syncAnimations();

        const nowRunning = new Set(retrievals.filter(function (r) { return r.state === "running"; })
            .map(function (r) { return r.assignment_id; }));
        const finished = [...running].filter(function (id) { return !nowRunning.has(id); });
        [...timerStarts.keys()].forEach(function (id) { if (!nowRunning.has(id)) timerStarts.delete(id); });
        running = nowRunning;

        clearTimeout(pollTimer);
        pollTimer = null;
        if (nowRunning.size > 0) pollTimer = setTimeout(poll, POLL_MS);

        return finished;
    }

    async function poll() {
        pollTimer = null;
        try {
            const response = await fetch("/api/retrievals", {cache: "no-store"});
            const data = await response.json().catch(function () { return null; });
            if (!response.ok || !data) throw new Error("server answered " + response.status);
            const finished = renderRetrievals(data.retrievals || []);
            if (finished.length > 0) {
                highlightAfterLoad = finished;
                await load();
            }
        } catch (e) {
            // the server may be restarting: keep trying, a bit slower
            clearTimeout(pollTimer);
            pollTimer = setTimeout(poll, POLL_MS * 3);
        }
    }

    // After a reload, briefly highlight assignments that just finished fetching and scroll to the first.
    function highlightFinished() {
        const ids = highlightAfterLoad;
        highlightAfterLoad = [];
        let first = null;
        ids.forEach(function (id) {
            const card = list.querySelector('.assignment[data-assignment-id="' + id + '"]');
            if (!card) return;
            card.classList.add("just-added");
            setTimeout(function () { card.classList.remove("just-added"); }, 2500);
            if (!first) first = card;
        });
        if (first) first.scrollIntoView({behavior: "smooth", block: "nearest"});
    }

    // ---------------------------------------------------------------- add pop-up

    const addForm = document.getElementById("add-form");
    const addKey = document.getElementById("add-api-key");
    const addId = document.getElementById("add-assignment-id");
    const addSubmit = document.getElementById("add-submit");
    const addError = document.getElementById("add-error");
    const addExists = document.getElementById("add-exists");
    const addExistsName = document.getElementById("add-exists-name");
    const addExistsError = document.getElementById("add-exists-error");
    const addExistsOverwrite = document.getElementById("add-exists-overwrite");
    const fieldErrors = {
        api_key: {input: addKey, error: document.getElementById("add-api-key-error")},
        assignment_id: {input: addId, error: document.getElementById("add-assignment-id-error")},
    };
    const addKeyReveal = document.getElementById("add-api-key-reveal");
    let addBusy = false;
    let addOpenCount = 0;   // the remembered key is only filled into the pop-up it was asked for

    // Show or hide the API key (the eye button at the right end of the field)
    function setKeyVisible(visible) {
        addKey.type = visible ? "text" : "password";
        addKeyReveal.setAttribute("aria-pressed", String(visible));
        const label = visible ? "Hide the API key" : "Show the API key";
        addKeyReveal.title = label;
        addKeyReveal.querySelector(".visually-hidden").textContent = label;
    }
    addKeyReveal.addEventListener("click", function () {
        const start = addKey.selectionStart, end = addKey.selectionEnd;
        setKeyVisible(addKey.type === "password");
        addKey.focus();
        try { addKey.setSelectionRange(start, end); } catch (e) { /* not important */ }
    });

    // The width of 43 password dots (an "ans_000000_000…" key) in the API key field; the dialog is made just
    // wide enough for them (see .add-dialog in app.css). Measured with the field itself, as the dot differs
    // per browser and system.
    function fitKeyField() {
        if (!addDialog.open) return;
        const value = addKey.value, type = addKey.type, width = addKey.style.width;
        addKey.type = "password";
        addKey.value = "x".repeat(43);
        addKey.style.width = "1px";
        const dots = addKey.scrollWidth;
        addKey.value = value;
        addKey.type = type;
        addKey.style.width = width;
        if (dots > 0) addDialog.style.setProperty("--key-dots-width", dots + "px");
    }

    // The key Ans accepted most recently (remembered by the program), or "" when there is none
    async function rememberedKey() {
        try {
            const response = await fetch("/api/ans-key", {cache: "no-store"});
            const data = await response.json().catch(function () { return null; });
            return (response.ok && data && data.api_key) || "";
        } catch (e) {
            return "";
        }
    }

    function setFieldError(field, message) {
        const f = fieldErrors[field];
        f.error.textContent = message || "";
        f.error.hidden = !message;
        f.input.classList.toggle("invalid", !!message);
        if (message) f.input.setAttribute("aria-invalid", "true"); else f.input.removeAttribute("aria-invalid");
    }

    function clearAddErrors() {
        setFieldError("api_key", null);
        setFieldError("assignment_id", null);
        addError.hidden = true;
        addExistsError.hidden = true;
    }

    // Accepts "1234567" or an Ans address such as https://ans.app/content/assignments/1234567/questions
    function parseAssignmentId(text) {
        text = text.trim();
        const fromUrl = text.match(/assignments\/(\d+)/);
        if (fromUrl) return fromUrl[1];
        return /^\d+$/.test(text) ? text : null;
    }

    function showAddForm() {
        addExists.hidden = true;
        addForm.hidden = false;
    }

    // overwrite: fetch it again from scratch without asking whether to overwrite ("Fetch again" on a warning)
    let addOverwriteFor = null;   // the assignment id that is fetched again without asking
    function openAddDialog(assignmentId, overwrite) {
        addOverwriteFor = overwrite ? String(assignmentId) : null;
        clearAddErrors();
        showAddForm();
        // the explanations start closed every time
        addDialog.querySelectorAll(".help-button").forEach(function (button) {
            document.getElementById(button.getAttribute("aria-controls")).hidden = true;
            button.setAttribute("aria-expanded", "false");
        });
        addKey.value = "";
        setKeyVisible(false);
        document.getElementById("add-api-key-remembered").hidden = currentSettings().remember_api_key === false;
        // empty every time, unless a "Try again" asks for a specific assignment
        addId.value = assignmentId !== undefined ? assignmentId : "";
        addSubmit.disabled = false;
        addSubmit.textContent = addOverwriteFor ? "Fetch again" : "Add";
        document.getElementById("add-dialog-title").textContent = addOverwriteFor ? "Fetch assignment again" : "Add assignment";
        addDialog.showModal();
        fitKeyField();
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitKeyField);
        addKey.focus();

        // fill in the last key that worked, unless the user started typing one meanwhile
        const opened = ++addOpenCount;
        rememberedKey().then(function (key) {
            if (!key || opened !== addOpenCount || !addDialog.open || addKey.value) return;
            addKey.value = key;
            addId.focus();
        });
    }

    function setBusy(busy, button, label) {
        addBusy = busy;
        addSubmit.disabled = busy;
        addExistsOverwrite.disabled = busy;
        if (button) button.textContent = label;
    }

    async function startRetrieval(overwrite) {
        if (addBusy) return;
        clearAddErrors();

        const apiKey = addKey.value.trim();
        const assignmentId = parseAssignmentId(addId.value);
        let invalid = false;
        if (!assignmentId) {
            setFieldError("assignment_id", addId.value.trim() ? "Fill in the number of the assignment, or paste " +
                "its Ans address." : "Fill in the assignment id.");
            addId.focus();
            invalid = true;
        }
        if (!apiKey) {
            setFieldError("api_key", "Fill in your Ans API key.");
            addKey.focus();
            invalid = true;
        }
        if (invalid) return;

        const button = overwrite ? addExistsOverwrite : addSubmit;
        const label = button.textContent;
        setBusy(true, button, "Checking with Ans…");

        try {
            const response = await fetch("/api/retrievals", {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify({api_key: apiKey, assignment_id: Number(assignmentId),
                    overwrite: !!overwrite || assignmentId === addOverwriteFor}),
            });
            const data = await response.json().catch(function () { return null; });

            if (response.status === 409 && data && data.code === "loaded") {
                addExistsName.textContent = data.name || ("Assignment " + assignmentId);
                addForm.hidden = true;
                addExists.hidden = false;
                addExistsOverwrite.focus();
                return;
            }
            if (!response.ok) {
                const message = (data && data.error) || ("The server answered " + response.status + ".");
                if (overwrite) {
                    // the key or id is wrong after all: back to the form, where the error is shown
                    showAddForm();
                }
                if (data && data.field && fieldErrors[data.field]) {
                    setFieldError(data.field, message);
                    fieldErrors[data.field].input.focus();
                } else {
                    addError.textContent = message;
                    addError.hidden = false;
                }
                return;
            }

            // Started: the program now remembers the key, the pop-up does not need to.
            addKey.value = "";
            addId.value = "";
            addDialog.close();
            // pick up the new progress card right away; a re-fetched assignment leaves "Loaded assignments"
            // (it is shown under "In progress" only, see GET /api/assignments)
            clearTimeout(pollTimer);
            running.add(data.retrieval.assignment_id);
            await load();
        } catch (e) {
            addError.textContent = "Could not reach the program (" + e.message + "). Is it still running?";
            addError.hidden = false;
            if (overwrite) showAddForm();
        } finally {
            setBusy(false, button, label);
        }
    }

    addForm.addEventListener("submit", function (event) {
        event.preventDefault();
        startRetrieval(false);
    });
    addExistsOverwrite.addEventListener("click", function () { startRetrieval(true); });
    document.getElementById("add-exists-back").addEventListener("click", function () {
        clearAddErrors();
        showAddForm();
        addId.focus();
    });

    // A pasted Ans address becomes just the assignment id, e.g.
    // https://ans.app/content/assignments/1234567/questions -> 1234567
    addId.addEventListener("input", function () {
        const value = addId.value.trim();
        if (/^\d+$/.test(value)) return;
        const id = parseAssignmentId(value);
        if (id) addId.value = id;
    });

    [addKey, addId].forEach(function (input) {
        input.addEventListener("input", function () {
            setFieldError(input === addKey ? "api_key" : "assignment_id", null);
        });
    });

    addDialog.querySelectorAll(".help-button").forEach(function (button) {
        const help = document.getElementById(button.getAttribute("aria-controls"));
        button.addEventListener("click", function () {
            help.hidden = !help.hidden;
            button.setAttribute("aria-expanded", String(!help.hidden));
        });
    });

    document.getElementById("add-dialog-close").addEventListener("click", function () { addDialog.close(); });
    addDialog.addEventListener("click", function (event) {
        if (event.target !== addDialog) return;
        const box = addDialog.getBoundingClientRect();
        const inside = event.clientX >= box.left && event.clientX <= box.right &&
            event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) addDialog.close();
    });
    // Do not keep the key in the page once the pop-up is closed (it is filled in again when it opens).
    addDialog.addEventListener("close", function () {
        addOpenCount += 1;
        addKey.value = "";
        setKeyVisible(false);
    });

    document.getElementById("add-button").addEventListener("click", function () { openAddDialog(); });

    // ---------------------------------------------------------------- incomplete assignments

    const incompleteDialog = document.getElementById("incomplete-dialog");
    const incompleteTitle = document.getElementById("incomplete-dialog-title");
    const incompleteName = document.getElementById("incomplete-name");
    const incompleteAsk = document.getElementById("incomplete-ask");
    const incompleteError = document.getElementById("incomplete-error");
    const incompleteRetry = document.getElementById("incomplete-retry");
    const incompleteKeyForm = document.getElementById("incomplete-key-form");
    const incompleteKey = document.getElementById("incomplete-api-key");
    const incompleteKeyError = document.getElementById("incomplete-api-key-error");
    const incompleteKeySubmit = document.getElementById("incomplete-key-submit");
    let incompleteShown = null;   // the assignment the pop-up is about

    function showIncomplete(assignment) {
        incompleteShown = assignment;
        const compute = assignment.incomplete_stage === "compute";
        incompleteTitle.textContent = "This assignment is incomplete";
        incompleteName.textContent = assignment.name;
        document.getElementById("incomplete-text-fetch").hidden = compute;
        document.getElementById("incomplete-text-compute").hidden = !compute;
        incompleteAsk.hidden = false;
        incompleteKeyForm.hidden = true;
        incompleteError.hidden = true;
        incompleteRetry.disabled = false;
        incompleteRetry.textContent = "Resume";
        incompleteDialog.showModal();
        incompleteRetry.focus();
    }

    // No stored API key (or none that Ans still accepts): ask for one in the pop-up
    function askIncompleteKey(hadKeys) {
        incompleteKeyForm.querySelector("#incomplete-key-text").textContent = hadKeys
            ? "The API key that was used before is no longer accepted by ANS. Fill in a valid API key to resume loading this assignment."
            : "No API key is stored for this assignment. Fill in your ANS API key to resume loading it.";
        incompleteAsk.hidden = true;
        incompleteKeyForm.hidden = false;
        incompleteKey.value = "";
        setIncompleteKeyError(null);
        incompleteKeySubmit.disabled = false;
        incompleteKeySubmit.textContent = "Resume";
        incompleteKey.focus();
    }

    function setIncompleteKeyError(message) {
        incompleteKeyError.textContent = message || "";
        incompleteKeyError.hidden = !message;
        incompleteKey.classList.toggle("invalid", !!message);
        if (message) incompleteKey.setAttribute("aria-invalid", "true"); else incompleteKey.removeAttribute("aria-invalid");
    }

    // Ask the program to resume; apiKey is undefined to use a stored key
    async function resumeIncomplete(assignment, apiKey) {
        const response = await fetch("/api/assignments/" + encodeURIComponent(assignment.id) + "/retry", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(apiKey ? {api_key: apiKey} : {}),
        });
        const data = await response.json().catch(function () { return null; });
        return {response: response, data: data};
    }

    async function resumeStarted(data) {
        incompleteDialog.close();
        // the assignment moves to "In progress"
        clearTimeout(pollTimer);
        running.add(data.retrieval.assignment_id);
        await poll();
        await load();
    }

    incompleteRetry.addEventListener("click", async function () {
        if (!incompleteShown || incompleteRetry.disabled) return;
        const assignment = incompleteShown;
        incompleteError.hidden = true;
        incompleteRetry.disabled = true;
        incompleteRetry.textContent = assignment.incomplete_stage === "compute" ? "Starting…" : "Checking with Ans…";
        try {
            const result = await resumeIncomplete(assignment);
            const data = result.data;
            if (result.response.status === 409 && data && data.code === "retry_failed") {
                if (incompleteShown === assignment) askIncompleteKey(!!data.had_keys);
                return;
            }
            if (!result.response.ok) throw new Error((data && data.error) || ("The server answered " + result.response.status + "."));
            await resumeStarted(data);
        } catch (e) {
            incompleteError.textContent = e.message;
            incompleteError.hidden = false;
        } finally {
            incompleteRetry.disabled = false;
            incompleteRetry.textContent = "Resume";
        }
    });

    incompleteKeyForm.addEventListener("submit", async function (event) {
        event.preventDefault();
        if (!incompleteShown || incompleteKeySubmit.disabled) return;
        const assignment = incompleteShown;
        const apiKey = incompleteKey.value.trim();
        if (!apiKey) {
            setIncompleteKeyError("Fill in your Ans API key.");
            incompleteKey.focus();
            return;
        }
        setIncompleteKeyError(null);
        incompleteKeySubmit.disabled = true;
        incompleteKeySubmit.textContent = "Checking with Ans…";
        try {
            const result = await resumeIncomplete(assignment, apiKey);
            const data = result.data;
            if (!result.response.ok) {
                throw new Error((data && data.error) || ("The server answered " + result.response.status + "."));
            }
            incompleteKey.value = "";
            await resumeStarted(data);
        } catch (e) {
            setIncompleteKeyError(e.message);
            incompleteKey.focus();
        } finally {
            incompleteKeySubmit.disabled = false;
            incompleteKeySubmit.textContent = "Resume";
        }
    });
    incompleteKey.addEventListener("input", function () { setIncompleteKeyError(null); });

    document.getElementById("incomplete-dialog-close").addEventListener("click", function () { incompleteDialog.close(); });
    incompleteDialog.addEventListener("click", function (event) {
        if (event.target !== incompleteDialog) return;
        const box = incompleteDialog.getBoundingClientRect();
        const inside = event.clientX >= box.left && event.clientX <= box.right &&
            event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) incompleteDialog.close();
    });
    incompleteDialog.addEventListener("close", function () {
        incompleteShown = null;
        incompleteKey.value = "";   // do not keep the key in the page
    });

    load();
})();
