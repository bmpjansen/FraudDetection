// Settings pop-up (the gear at the top right of the landing page). Every change is saved right away
// (PUT /api/settings, see settings.py) and applied to the page: dark mode and the highlight colours via
// attributes on <html> (base.html sets them when a page is loaded), the order of the assignments by
// landing.js (it listens for "settingschange").
//
// Other scripts use window.appSettings:
//     appSettings.get()                    the current settings
//     appSettings.open({highlight: "reminder"}) -> Promise, resolved when the pop-up is closed

(function () {
    "use strict";

    let current = {};
    try {
        current = JSON.parse(document.getElementById("settings-data").textContent) || {};
    } catch (e) {
        current = {};
    }

    function apply() {
        const root = document.documentElement;
        root.dataset.theme = current.dark_mode ? "dark" : "light";
        root.dataset.highlight = current.highlight_colors || "standard";
    }

    function changed(changes) {
        document.dispatchEvent(new CustomEvent("settingschange", {detail: {settings: current, changes: changes}}));
    }

    const dialog = document.getElementById("settings-dialog");
    if (!dialog) {
        window.appSettings = {get: function () { return current; }, open: function () { return Promise.resolve(); }};
        return;
    }

    const errorBox = document.getElementById("settings-error");
    const reminderAfter = document.getElementById("set-reminder-after");
    const rememberKey = document.getElementById("set-remember-key");
    const darkMode = document.getElementById("set-dark-mode");
    const highlight = document.getElementById("set-highlight");
    const courseSort = document.getElementById("set-course-sort");
    const assignmentSort = document.getElementById("set-assignment-sort");
    const reminderSetting = document.getElementById("setting-reminder");

    let saving = Promise.resolve();   // saves one after the other, in the order they were made
    let onClose = [];

    function showError(message) {
        errorBox.textContent = message || "";
        errorBox.hidden = !message;
    }

    // Show the current settings in the pop-up
    function fill() {
        reminderAfter.value = current.reminder_after;
        rememberKey.setAttribute("aria-checked", String(!!current.remember_api_key));
        darkMode.setAttribute("aria-checked", String(!!current.dark_mode));
        highlight.querySelectorAll(".scheme-option").forEach(function (option) {
            const on = option.dataset.value === current.highlight_colors;
            option.setAttribute("aria-checked", String(on));
            option.tabIndex = on ? 0 : -1;
        });
        courseSort.value = current.course_sort;
        assignmentSort.value = current.assignment_sort;
    }

    function save(changes) {
        const before = Object.assign({}, current);
        current = Object.assign({}, current, changes);
        apply();
        fill();
        changed(changes);
        showError(null);

        saving = saving.then(async function () {
            try {
                const response = await fetch("/api/settings", {
                    method: "PUT",
                    headers: {"Content-Type": "application/json"},
                    body: JSON.stringify(changes),
                });
                const data = await response.json().catch(function () { return null; });
                if (!response.ok) throw new Error((data && data.error) || ("the server answered " + response.status));
            } catch (e) {
                // put back what it was, so the page shows what is stored
                Object.keys(changes).forEach(function (key) { current[key] = before[key]; });
                apply();
                fill();
                changed(changes);
                showError("Could not save this setting (" + e.message + ").");
            }
        });
        return saving;
    }

    reminderAfter.addEventListener("change", function () { save({reminder_after: reminderAfter.value}); });
    courseSort.addEventListener("change", function () { save({course_sort: courseSort.value}); });
    assignmentSort.addEventListener("change", function () { save({assignment_sort: assignmentSort.value}); });
    // Turning it off removes all stored keys (also those of assignments that are loading or incomplete):
    // ask first, when there is one
    const forgetDialog = document.getElementById("forget-key-dialog");
    let forgetConfirmed = false;

    async function hasStoredKey() {
        try {
            const response = await fetch("/api/ans-key", {cache: "no-store"});
            const data = await response.json().catch(function () { return null; });
            return !!(response.ok && data && (data.api_key || data.any_stored));
        } catch (e) {
            return true;   // not sure: better to ask
        }
    }

    rememberKey.addEventListener("click", async function () {
        if (rememberKey.getAttribute("aria-checked") !== "true") {
            save({remember_api_key: true});
            return;
        }
        if (await hasStoredKey()) {
            forgetConfirmed = false;
            forgetDialog.showModal();
            return;
        }
        save({remember_api_key: false});
    });
    document.getElementById("forget-key-confirm").addEventListener("click", function () {
        forgetConfirmed = true;
        forgetDialog.close();
    });
    document.getElementById("forget-key-cancel").addEventListener("click", function () { forgetDialog.close(); });
    forgetDialog.addEventListener("close", function () {
        if (forgetConfirmed) save({remember_api_key: false});
        forgetConfirmed = false;
        rememberKey.focus();
    });
    darkMode.addEventListener("click", function () {
        save({dark_mode: darkMode.getAttribute("aria-checked") !== "true"});
    });

    // the colour schemes are a group of radio buttons: click, or arrow keys to move between them
    const schemes = Array.from(highlight.querySelectorAll(".scheme-option"));
    schemes.forEach(function (option, i) {
        option.addEventListener("click", function () {
            if (option.dataset.value !== current.highlight_colors) save({highlight_colors: option.dataset.value});
        });
        option.addEventListener("keydown", function (event) {
            const step = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1}[event.key];
            if (!step) return;
            event.preventDefault();
            const next = schemes[(i + step + schemes.length) % schemes.length];
            next.focus();
            next.click();
        });
    });

    dialog.querySelectorAll(".help-button").forEach(function (button) {
        const help = document.getElementById(button.getAttribute("aria-controls"));
        button.addEventListener("click", function () {
            help.hidden = !help.hidden;
            button.setAttribute("aria-expanded", String(!help.hidden));
        });
    });

    // opts.highlight === "reminder": briefly highlight the reminder setting (from the reminder pop-up)
    function open(opts) {
        fill();
        showError(null);
        dialog.querySelectorAll(".help-button").forEach(function (button) {
            document.getElementById(button.getAttribute("aria-controls")).hidden = true;
            button.setAttribute("aria-expanded", "false");
        });
        if (!dialog.open) dialog.showModal();

        if (opts && opts.highlight === "reminder") {
            reminderSetting.classList.remove("is-highlighted");
            void reminderSetting.offsetWidth;   // restart the animation
            reminderSetting.classList.add("is-highlighted");
            reminderSetting.scrollIntoView({block: "nearest"});
            reminderAfter.focus();
        } else {
            document.getElementById("settings-dialog-close").focus();
        }
        return new Promise(function (resolve) { onClose.push(resolve); });
    }

    reminderSetting.addEventListener("animationend", function () { reminderSetting.classList.remove("is-highlighted"); });

    document.getElementById("settings-dialog-close").addEventListener("click", function () { dialog.close(); });
    dialog.addEventListener("click", function (event) {
        if (event.target !== dialog) return;
        const box = dialog.getBoundingClientRect();
        const inside = event.clientX >= box.left && event.clientX <= box.right &&
            event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) dialog.close();
    });
    dialog.addEventListener("close", function () {
        reminderSetting.classList.remove("is-highlighted");
        const waiting = onClose;
        onClose = [];
        // after the last change was saved, so whoever waits sees the stored settings
        saving.then(function () { waiting.forEach(function (resolve) { resolve(current); }); });
    });

    const button = document.getElementById("settings-button");
    if (button) button.addEventListener("click", function () { open(); });

    window.appSettings = {
        get: function () { return current; },
        open: open,
    };
})();
