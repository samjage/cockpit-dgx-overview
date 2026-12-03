"use strict";

/* Outer shell: one tab per cluster in config.json. Each tab is an iframe
   running index.html?cluster=<name>, so every cluster has its own globals,
   timer, DOM and ssh key. The shell itself only runs a light `hostname` over
   ssh per cluster every minute for the status dots. */

const STATUS_CHECK_MS = 60000;
const SETTINGS = "⚙ Settings";
const OVERVIEW = "All clusters";
const LAST_TAB_KEY = "dgx-last-tab";

let home = null;
let clusters = [];          /* validated config entries */
let frames = {};            /* name -> iframe, created on first click */
let activeName = null;
let checking = {};
let showOverview = true;     /* config.json "overview": false hides the tab */

function loadShellConfig() {
    return cockpit.user().then(function (u) {
        home = u.home;
        return cockpit.file(dgxConfigPath(home)).read();
    }).then(function (raw) {
        if (!raw) return null;
        try { return JSON.parse(raw); } catch (e) { console.warn("[shell] config.json parse failed:", e); return null; }
    }).catch(function () { return null; });
}

/* Well-formed entries only; first one wins on a duplicate name. Invalid
   entries still get a tab (so the error is visible) but never an ssh call. */
function readClusters(list) {
    var seen = {}, out = [];
    (Array.isArray(list) ? list : []).forEach(function (c) {
        if (!c || typeof c.name !== "string" || !c.name.trim()) return;
        var name = c.name.trim();
        if (seen[name] || name === SETTINGS || name === OVERVIEW) { console.warn("[shell] cluster name ignored: " + name); return; }
        seen[name] = true;
        out.push({ name: name, host: c.host, user: c.user, key: c.key, port: c.port, problem: dgxValidate(c) });
    });
    return out;
}

function frameUrl(name) {
    if (name === SETTINGS) return "settings.html";
    if (name === OVERVIEW) return "overview.html?shell=1";
    return "index.html?cluster=" + encodeURIComponent(name) + "&shell=1";
}

/* ---- tabs ---- */

function tabList() {
    var names = clusters.map(function (c) { return c.name; });
    if (names.length && showOverview) names.unshift(OVERVIEW);
    return names.concat([SETTINGS]);
}

function buildTabs() {
    var bar = document.getElementById("cluster-tabs");
    bar.innerHTML = "";
    tabList().forEach(function (name) {
        var btn = document.createElement("button");
        btn.className = "cluster-tab";
        btn.setAttribute("role", "tab");
        btn.setAttribute("data-cluster", name);
        if (name === SETTINGS) btn.classList.add("settings-tab");
        else if (name === OVERVIEW) btn.classList.add("overview-tab");
        else {
            var dot = document.createElement("span");
            dot.className = "status-dot unknown";
            dot.title = "Not checked yet";
            btn.appendChild(dot);
        }
        var label = document.createElement("span");
        label.textContent = name;
        btn.appendChild(label);
        btn.addEventListener("click", function () { activate(name); });
        bar.appendChild(btn);
    });
}

function activate(name) {
    if (!frames[name]) {
        var f = document.createElement("iframe");
        f.className = "cluster-frame";
        f.setAttribute("data-cluster", name);
        f.src = frameUrl(name);
        document.getElementById("cluster-frames").appendChild(f);
        frames[name] = f;
    }
    activeName = name;
    try { window.localStorage.setItem(LAST_TAB_KEY, name); } catch (e) { /* storage unavailable */ }
    Object.keys(frames).forEach(function (n) {
        var on = n === name;
        frames[n].classList.toggle("hidden", !on);
        send(frames[n], on ? "dgx-resume" : "dgx-pause");
    });
    document.querySelectorAll(".cluster-tab").forEach(function (t) {
        var on = t.getAttribute("data-cluster") === name;
        t.classList.toggle("active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
    });
}

function send(frame, type) {
    if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: type }, window.location.origin);
}

/* A frame that just loaded asks whether it may run; only the visible one may.
   This also covers pause messages sent before the frame was listening. */
window.addEventListener("message", function (e) {
    if (e.origin !== window.location.origin || !e.data) return;
    if (e.data.type === "dgx-config-changed" && frames[SETTINGS] && frames[SETTINGS].contentWindow === e.source) {
        window.location.reload();
        return;
    }
    if (e.data.type === "dgx-open-tab" && frames[OVERVIEW] && frames[OVERVIEW].contentWindow === e.source) {
        if (clusters.some(function (c) { return c.name === e.data.name; })) activate(e.data.name);
        return;
    }
    if (e.data.type !== "dgx-ready") return;
    Object.keys(frames).forEach(function (n) {
        if (frames[n].contentWindow === e.source) send(frames[n], n === activeName ? "dgx-resume" : "dgx-pause");
    });
});

/* ---- status dots ---- */

function setDot(name, state, title) {
    document.querySelectorAll(".cluster-tab").forEach(function (t) {
        if (t.getAttribute("data-cluster") !== name) return;
        var dot = t.querySelector(".status-dot");
        if (!dot) return;
        dot.className = "status-dot " + state;
        dot.title = title;
    });
}

function checkCluster(c) {
    if (checking[c.name]) return Promise.resolve();
    if (c.problem) { setDot(c.name, "bad", c.problem); return Promise.resolve(); }
    checking[c.name] = true;
    var when = function () { return " · checked " + new Date().toLocaleTimeString(); };
    return cockpit.spawn(["test", "-r", c.key], { err: "message" }).then(function () {
        return cockpit.spawn(dgxSshArgs(c, home, ["hostname"], 20), { err: "message" });
    }, function () {
        throw new Error("key not readable: " + c.key);
    }).then(function (out) {
        setDot(c.name, "ok", "Online · " + out.trim() + " (" + c.user + "@" + c.host + ")" + when());
    }).catch(function (err) {
        setDot(c.name, "bad", "Offline · " + dgxCleanErr(err) + when());
    }).then(function () { checking[c.name] = false; });
}

function checkAll() { clusters.forEach(checkCluster); }

/* ---- start ---- */

document.addEventListener("DOMContentLoaded", function () {
    loadShellConfig().then(function (cfg) {
        clusters = readClusters(cfg && cfg.clusters);
        showOverview = !(cfg && cfg.overview === false);
        buildTabs();
        var tabs = tabList(), last = null;
        try { last = window.localStorage.getItem(LAST_TAB_KEY); } catch (e) { /* storage unavailable */ }
        /* no clusters yet: open Settings */
        activate(tabs.indexOf(last) !== -1 ? last : tabs[0]);
        checkAll();
        window.setInterval(checkAll, STATUS_CHECK_MS);
    });
});
