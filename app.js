"use strict";

/* DGX Cluster Overview - single-cluster page.
   Everything comes from ONE ssh connection per refresh to the cluster's head
   node, using only that cluster's key. A fixed script is sent on stdin; no
   value typed in the browser is ever part of the remote command line. */

/* common.js supplies the config path, validation and the ssh argv (browser:
   loaded first as a script; node tests: required here) */
if (typeof require !== "undefined" && typeof dgxSshArgs === "undefined") {
    var _common = require("./common.js");
    var DGX_CONFIG_DIR = _common.DGX_CONFIG_DIR, dgxValidate = _common.dgxValidate,
        dgxSshArgs = _common.dgxSshArgs, dgxCleanErr = _common.dgxCleanErr, dgxConfigPath = _common.dgxConfigPath;
}
if (typeof require !== "undefined" && typeof buildModel === "undefined") {
    var _model = require("./model.js");
    var REMOTE_SCRIPT = _model.REMOTE_SCRIPT, buildModel = _model.buildModel, computeHealth = _model.computeHealth,
        slurmBad = _model.slurmBad, slurmWarn = _model.slurmWarn;
}
const CONFIG_DIR = DGX_CONFIG_DIR;
const DEFAULT_REFRESH_S = 30;
const SSH_TIMEOUT_S = 90;

let home = null;
let cluster = null;          /* {name, host, user, key, port} */
let blocked = false;         /* fail closed: true means no command may run */
let blockedMsg = "";

/* inside shell.html (&shell=1) the page starts paused and only runs while the
   shell says it is the visible tab */
const IN_SHELL = typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("shell") === "1" && window.parent !== window;
let paused = IN_SHELL;
let refreshMs = DEFAULT_REFRESH_S * 1000;
let refreshTimer = null;
let inflight = false;
let lastStart = null;
let lastUpdated = null;
let actionsEnabled = false;   /* config.json "actions": true, set in Settings */
let lastModel = null;         /* what the cluster last reported; actions must target nodes in it */

/* ------------------------------------------------------------ browser side */

function $(id) { return document.getElementById(id); }

function esc(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}

function cleanErr(err) { return dgxCleanErr(err); }

function showError(msg) {
    var box = $("error-box");
    box.textContent = msg || "";
    box.style.display = msg ? "block" : "none";
}

function block(msg) {
    blocked = true;
    blockedMsg = msg;
    showError(msg + ". No commands were run.");
    $("cluster-name").textContent = (cluster ? cluster.name : (requestedName() || "?")) + " · not available";
    stopTimer();
}

function requestedName() {
    var v = new URLSearchParams(window.location.search).get("cluster");
    return v && v.trim() ? v.trim() : null;
}

function validate(c) { return dgxValidate(c); }

function loadConfig() {
    return cockpit.user().then(function (u) {
        home = u.home;
        return cockpit.file(dgxConfigPath(home)).read();
    }).then(function (raw) {
        var cfg = raw ? JSON.parse(raw) || {} : {};
        actionsEnabled = cfg.actions === true;
        if (typeof cfg.refreshSeconds === "number" && cfg.refreshSeconds >= 10 && cfg.refreshSeconds <= 600) {
            refreshMs = Math.round(cfg.refreshSeconds) * 1000;
        }
        return Array.isArray(cfg.clusters) ? cfg.clusters : [];
    });
}

function pickCluster(list) {
    var want = requestedName();
    var c = null;
    if (want) {
        c = list.find(function (x) { return x && x.name === want; }) || null;
        if (!c) return Promise.reject(new Error("Unknown cluster \"" + want + "\" (not in config.json clusters)"));
    } else if (list.length === 1) {
        c = list[0];
    } else if (list.length === 0) {
        return Promise.reject(new Error("No clusters configured. Add one to ~" + CONFIG_DIR + "/config.json"));
    } else {
        return Promise.reject(new Error("Several clusters configured; open with ?cluster=<name>"));
    }
    var problem = validate(c);
    if (problem) return Promise.reject(new Error(problem));
    /* the key must exist and be readable; its contents are never read here */
    return cockpit.spawn(["test", "-r", c.key], { err: "message" }).then(function () { return c; }, function () {
        throw new Error("Key file for cluster \"" + c.name + "\" not readable: " + c.key);
    });
}

function sshArgs(c) { return dgxSshArgs(c, home, ["bash", "-l", "-s"], SSH_TIMEOUT_S); }

function collect() {
    if (blocked || !cluster) return Promise.reject(new Error(blockedMsg || "no cluster"));
    var proc = cockpit.spawn(sshArgs(cluster), { err: "message" });
    proc.input(REMOTE_SCRIPT);
    return proc;
}

/* ------------------------------------------------------------ rendering */

function badgeFor(state) {
    var s = String(state).toLowerCase();
    if (/^up$|^idle|^alloc|^mix|^true$|^completing/.test(s)) return "ok";
    if (/drain|maint|pending|reserved|terminating/.test(s)) return "warn";
    if (/down|fail|not|false|unknown|closed/.test(s)) return "bad";
    return "info";
}

function setPanel(name, show) {
    document.querySelectorAll('section[data-panel="' + name + '"]').forEach(function (el) {
        el.classList.toggle("hidden", !show);
    });
}

function card(label, value, state) {
    return '<div class="card ' + (state || "") + '"><div class="label">' + esc(label) + '</div><div class="value">' + esc(value) + "</div></div>";
}

function rows(tbodySel, html, cols, empty) {
    $(tbodySel).querySelector("tbody").innerHTML = html ||
        '<tr><td colspan="' + cols + '" class="section-empty">' + esc(empty) + "</td></tr>";
}

function render(m) {
    var h = computeHealth(m);
    var hero = $("health-hero");
    hero.className = "health-hero " + h.state;
    $("health-title").textContent = h.title;
    $("health-sub").textContent = h.issues.join(" · ") || "All nodes up · no failing checks";

    /* cards */
    var cards = [];
    if (m.devices) {
        var up = m.devices.filter(function (d) { return d.state === "UP"; }).length;
        cards.push(card("Nodes up (BCM)", up + " / " + m.devices.length, up === m.devices.length ? "ok" : "bad"));
    }
    var gpuCount = 0, gpuFresh = 0;
    Object.keys(m.gpus).forEach(function (n) {
        var dev = (m.devices || []).find(function (d) { return d.name === n; });
        gpuCount += m.gpus[n].length;
        if (dev && dev.state === "UP") gpuFresh += m.gpus[n].length;
    });
    if (gpuCount) cards.push(card("GPUs reporting", gpuFresh + " / " + gpuCount, gpuFresh === gpuCount ? "ok" : "bad"));
    var failing = 0;   /* same rule as the hero: checks on nodes that are UP (others are stale) */
    Object.keys(m.health).forEach(function (n) {
        var dev = (m.devices || []).find(function (d) { return d.name === n; });
        if (dev && dev.state === "UP") failing += m.health[n].length;
    });
    if (m.devices) cards.push(card("Failing checks", failing, failing ? "warn" : "ok"));
    if (m.slurmNodes) {
        var sOk = m.slurmNodes.filter(function (n) { return !slurmBad(n.state) && !slurmWarn(n.state); }).length;
        cards.push(card("Slurm nodes usable", sOk + " / " + m.slurmNodes.length, sOk === m.slurmNodes.length ? "ok" : "bad"));
    }
    if (m.slurmJobs) {
        var run = m.slurmJobs.filter(function (j) { return j.state === "RUNNING"; }).length;
        cards.push(card("Jobs running / pending", run + " / " + (m.slurmJobs.length - run), ""));
    }
    if (m.k8sNodes) {
        var kr = m.k8sNodes.filter(function (n) { return n.ready === "True"; }).length;
        cards.push(card("Kubernetes ready", kr + " / " + m.k8sNodes.length, kr === m.k8sNodes.length ? "ok" : "bad"));
    }
    $("cards").innerHTML = cards.join("");

    /* BCM nodes */
    setPanel("bcm", !!m.devices);
    if (m.devices) {
        rows("bcm-table", m.devices.map(function (d) {
            var checks = (m.health[d.name] || []).map(function (c) {
                return '<div><span class="badge ' + (c.status === "FAIL" ? "bad" : "warn") + '">' + esc(c.status) + "</span> " +
                    esc(c.check + (c.param ? " (" + c.param + ")" : "")) +
                    (c.info ? ' <span class="hint">' + esc(c.info) + "</span>" : "") +
                    ' <span class="hint">· ' + esc(c.age) + " ago</span></div>";
            }).join("");
            return "<tr><td>" + esc(d.name) + "</td><td>" + esc(d.type) + "</td><td>" + esc(d.category || "-") +
                "</td><td>" + esc(d.ip) + '</td><td><span class="badge ' + badgeFor(d.state) + '">' + esc(d.state) + "</span>" +
                (d.note ? ' <span class="hint">' + esc(d.note) + "</span>" : "") + "</td><td>" + (checks || '<span class="hint">none</span>') + "</td></tr>";
        }).join(""), 6, "No devices");
    }

    /* GPUs */
    var gpuNodes = Object.keys(m.gpus).filter(function (n) { return m.gpus[n].length; });
    setPanel("gpus", gpuNodes.length > 0);
    rows("gpu-table", gpuNodes.map(function (n) {
        var dev = (m.devices || []).find(function (d) { return d.name === n; });
        var stale = dev && dev.state !== "UP";
        return m.gpus[n].map(function (g, i) {
            var util = g.gpu_utilization ? g.gpu_utilization.value : null;
            var temp = g.gpu_temperature ? g.gpu_temperature.value : null;
            var tcls = temp === null ? "" : temp >= 85 ? "bad" : temp >= 75 ? "warn" : "ok";
            var dbe = g.gpu_ecc_dbe_vol ? g.gpu_ecc_dbe_vol.value : null;
            var xid = g.gpu_xid_error ? g.gpu_xid_error.value : null;
            var age = (g.gpu_utilization || g.gpu_temperature || {}).age || "";
            return "<tr" + (stale ? ' class="stale"' : "") + "><td>" + (i === 0 ? esc(n) + (stale ? '<div class="hint">node ' + esc(dev.state) + ", data " + esc(age) + " old</div>" : "") : "") +
                "</td><td>" + esc(g.gpu) + "</td><td>" +
                (util === null ? "-" : '<div class="usage-bar"><div class="bar-track"><div class="bar-fill ' + (util >= 90 ? "warn" : "ok") + '" data-pct="' + Math.min(100, Math.max(0, util)) + '"></div></div><span>' + esc(Math.round(util)) + "%</span></div>") +
                "</td><td>" + esc(g.gpu_mem_used ? g.gpu_mem_used.raw + (g.gpu_mem_total ? " / " + g.gpu_mem_total.raw : "") : "-") +
                '</td><td><span class="' + tcls + '-text">' + esc(g.gpu_temperature ? g.gpu_temperature.raw : "-") + "</span></td><td>" +
                esc(g.gpu_power_usage ? g.gpu_power_usage.raw : "-") + '</td><td>' +
                (dbe === null ? "-" : '<span class="badge ' + (dbe > 0 ? "bad" : "ok") + '">' + esc(dbe) + "</span>") + "</td><td>" +
                (xid === null ? "-" : '<span class="badge ' + (xid > 0 ? "warn" : "ok") + '">' + esc(xid) + "</span>") + "</td></tr>";
        }).join("");
    }).join(""), 8, "No GPU metrics");

    /* Slurm */
    setPanel("slurm", !!m.slurmNodes);
    if (m.slurmNodes) {
        rows("slurm-nodes-table", m.slurmNodes.map(function (n) {
            return "<tr><td>" + esc(n.name) + '</td><td><span class="badge ' + badgeFor(n.state) + '">' + esc(n.state) + "</span></td><td>" +
                esc(n.partition) + "</td><td>" + esc(n.gres) + "</td><td>" + esc(n.cpus) + "</td><td>" + esc(n.reason || "-") +
                (n.since && n.reason ? ' <span class="hint">since ' + esc(n.since.replace("T", " ")) + "</span>" : "") + "</td>" +
                actionCell(/drain|down|fail/i.test(n.state) ? "resume" : "drain", n.name) + "</tr>";
        }).join(""), 7, "No Slurm nodes");
        rows("slurm-jobs-table", (m.slurmJobs || []).map(function (j) {
            return "<tr><td>" + esc(j.id) + "</td><td>" + esc(j.partition) + "</td><td>" + esc(j.name) + "</td><td>" + esc(j.user) +
                '</td><td><span class="badge ' + (j.state === "RUNNING" ? "ok" : j.state === "PENDING" ? "warn" : "info") + '">' + esc(j.state) +
                "</span></td><td>" + esc(j.time) + "</td><td>" + esc(j.nodes) + "</td><td>" + esc(j.gres) + "</td><td>" + esc(j.where) + "</td></tr>";
        }).join(""), 9, "No jobs");
    }

    /* Kubernetes */
    setPanel("k8s", !!m.k8sNodes);
    if (m.k8sNodes) {
        rows("k8s-nodes-table", m.k8sNodes.map(function (n) {
            var ready = n.ready === "True" ? "Ready" : n.ready === "False" ? "NotReady" : "Unknown";
            return "<tr><td>" + esc(n.name) + '</td><td><span class="badge ' + (ready === "Ready" ? "ok" : "bad") + '">' + ready +
                "</span>" + (n.unschedulable ? ' <span class="badge warn">SchedulingDisabled</span>' : "") +
                "</td><td>" + esc(n.roles || "-") + "</td><td>" + esc(n.gpu_cap ? (n.gpu_alloc || "0") + " / " + n.gpu_cap : "-") +
                "</td><td>" + esc(n.gpu_product || "-") + "</td><td>" + esc(n.kubelet || "") + "</td>" +
                actionCell(n.unschedulable ? "uncordon" : "cordon", n.name) + "</tr>";
        }).join(""), 7, "No nodes");
        rows("k8s-pods-table", (m.k8sPods || []).map(function (p) {
            return "<tr><td>" + esc(p.ns) + "</td><td>" + esc(p.name) + '</td><td><span class="badge ' + badgeFor(p.state) + '">' +
                esc(p.state) + "</span></td><td>" + esc(p.node || "-") + "</td><td>" + esc((p.since || "").replace("T", " ").replace("Z", "")) + "</td></tr>";
        }).join("") + (m.k8sPodsTotal > m.k8sPods.length ? '<tr><td colspan="5" class="hint">Showing ' + m.k8sPods.length +
            " of " + m.k8sPodsTotal + ". Full list on the head node: kubectl get pods -A --field-selector=status.phase!=Running</td></tr>" : ""), 5, "All pods running");
    }

    document.querySelectorAll(".action-col").forEach(function (el) { el.style.display = actionsEnabled ? "" : "none"; });
    document.querySelectorAll("button[data-action]").forEach(function (b) {
        b.addEventListener("click", function () { runAction(b.getAttribute("data-action"), b.getAttribute("data-node")); });
    });
    lastModel = m;

    /* Cockpit's CSP blocks inline style="", so sizes are set through the DOM */
    document.querySelectorAll("[data-pct]").forEach(function (el) {
        el.style.width = el.getAttribute("data-pct") + "%";
    });
    if (m.errors.length) showError(m.errors.join(" · "));
}

/* ------------------------------------------------------------ node actions
   Off unless config.json has "actions": true. The node must be one the
   cluster just reported. Node name and reason travel base64-encoded inside a
   fixed script, so nothing typed here can become a shell command remotely. */

const ACTIONS = {
    drain:    { label: "Drain",    what: "Slurm node",      list: "slurmNodes", cmd: '$S scontrol update nodename="$N" state=drain reason="$R"' },
    resume:   { label: "Resume",   what: "Slurm node",      list: "slurmNodes", cmd: '$S scontrol update nodename="$N" state=resume' },
    cordon:   { label: "Cordon",   what: "Kubernetes node", list: "k8sNodes",   cmd: 'kubectl cordon "$N"' },
    uncordon: { label: "Uncordon", what: "Kubernetes node", list: "k8sNodes",   cmd: 'kubectl uncordon "$N"' }
};

function actionCell(kind, node) {
    if (!actionsEnabled) return '<td class="action-col"></td>';
    return '<td class="action-col"><button class="small ' + (kind === "drain" || kind === "cordon" ? "danger" : "secondary") +
        '" data-action="' + kind + '" data-node="' + esc(node) + '">' + ACTIONS[kind].label + "</button></td>";
}

function b64(str) { return window.btoa(unescape(encodeURIComponent(str))); }

function actionScript(kind, node, reason) {
    return [
        'export PATH="/cm/local/apps/cmd/bin:/cm/local/apps/slurm/current/bin:$PATH"',
        "type module >/dev/null 2>&1 && module load slurm >/dev/null 2>&1",
        "N=\"$(printf %s '" + b64(node) + "' | base64 -d)\"",
        "R=\"$(printf %s '" + b64(reason || "") + "' | base64 -d)\"",
        'S=""; [ "$(id -u)" -eq 0 ] || S="sudo -n"',
        ACTIONS[kind].cmd + " 2>&1",
        'echo "@@@DONE $?"', ""].join("\n");
}

function runAction(kind, node) {
    var a = ACTIONS[kind];
    if (!actionsEnabled || !a || blocked || !cluster || !lastModel) return;
    var list = lastModel[a.list] || [];
    if (!list.some(function (n) { return n.name === node; }) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(node)) {
        showError("Refused: " + node + " is not a " + a.what + " that " + cluster.name + " reported.");
        return;
    }
    var reason = "";
    if (kind === "drain") {
        reason = window.prompt("[Cluster: " + cluster.name + "]\n\nReason for draining Slurm node " + node + " (required):", "");
        if (reason === null) return;
        reason = reason.trim();
        if (!reason || reason.length > 120) { showError("Drain needs a reason of 1-120 characters."); return; }
    }
    var effect = {
        drain: "Running jobs keep running; no new jobs start on it.",
        resume: "It will accept jobs again.",
        cordon: "Running pods stay; no new pods are scheduled on it.",
        uncordon: "New pods can be scheduled on it again."
    }[kind];
    if (!window.confirm("[Cluster: " + cluster.name + " (" + cluster.user + "@" + cluster.host + ")]\n\n" +
        a.label + " " + a.what + " " + node + "?" + (reason ? "\nReason: " + reason : "") + "\n\n" + effect)) return;

    $("status-msg").textContent = a.label + " " + node + "...";
    var proc = cockpit.spawn(dgxSshArgs(cluster, home, ["bash", "-l", "-s"], 60), { err: "message" });
    proc.input(actionScript(kind, node, reason));
    proc.then(function (out) {
        var m = out.match(/@@@DONE (\d+)/);
        var body = out.replace(/@@@DONE \d+\s*$/, "").trim();
        if (!m || m[1] !== "0") throw new Error(body || "command failed");
        showError("");
        $("status-msg").textContent = a.label + " " + node + " on " + cluster.name + ": done. " + body.split("\n").pop();
        if (refreshTimer) { stopTimer(); startTimer(); } else refresh();
    }).catch(function (err) {
        var msg = cleanErr(err);
        if (/a password is required|sudo:/i.test(msg)) msg += " (the SSH user needs passwordless sudo for scontrol, or use root)";
        showError(a.label + " " + node + " on " + cluster.name + " failed: " + msg);
        $("status-msg").textContent = "";
    });
}

/* ------------------------------------------------------------ refresh loop */

function refresh() {
    if (blocked || inflight || paused) return;
    inflight = true;
    lastStart = Date.now();
    tickClock();
    collect().then(function (out) {
        showError("");
        var m = buildModel(out);
        if (!m.devices && !m.slurmNodes && !m.k8sNodes) {
            showError("Connected to " + cluster.host + " but found no cmsh, sinfo or kubectl there.");
        }
        render(m);
        lastUpdated = new Date();
    }).catch(function (err) {
        var msg = cleanErr(err);
        if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(msg)) {
            msg += ". The head node's SSH host key changed; check it, then remove its line from ~" + CONFIG_DIR + "/known_hosts";
        }
        showError("Cannot reach " + cluster.name + " (" + cluster.user + "@" + cluster.host + "): " + msg);
        var hero = $("health-hero");
        hero.className = "health-hero bad";
        $("health-title").textContent = "Unreachable";
        $("health-sub").textContent = msg;
    }).then(function () { inflight = false; tickClock(); });
}

function startTimer() {
    if (blocked || paused || refreshTimer || document.hidden) return;
    refresh();
    refreshTimer = window.setInterval(refresh, refreshMs);
}

function stopTimer() {
    if (refreshTimer) { window.clearInterval(refreshTimer); refreshTimer = null; }
}

function tickClock() {
    var el = $("refresh-clock");
    if (!el) return;
    var parts = [];
    if (inflight) parts.push("Refreshing\u2026");
    if (lastUpdated) parts.push("Updated " + lastUpdated.toLocaleTimeString());
    if (inflight) { /* countdown resumes once this refresh finishes */ }
    else if (refreshTimer && lastStart) parts.push("next refresh in " + Math.max(0, Math.ceil((lastStart + refreshMs - Date.now()) / 1000)) + "s");
    else if (cluster && !blocked) parts.push("auto-refresh paused");
    el.textContent = parts.join(" · ");
}

if (typeof document !== "undefined") {
    window.setInterval(tickClock, 1000);

    document.addEventListener("visibilitychange", function () {
        /* a hidden tab in the shell stays paused even when the browser tab regains focus */
        if (blocked || !cluster || paused) return;
        if (document.hidden) stopTimer(); else startTimer();
        tickClock();
    });

    /* pause/resume from shell.js; only trust our own parent on our own origin */
    window.addEventListener("message", function (e) {
        if (!IN_SHELL || e.source !== window.parent || e.origin !== window.location.origin || !e.data) return;
        if (e.data.type === "dgx-pause") { paused = true; stopTimer(); tickClock(); }
        else if (e.data.type === "dgx-resume") { paused = false; startTimer(); tickClock(); }
    });

    document.addEventListener("DOMContentLoaded", function () {
        /* footer version from this package's own manifest */
        window.fetch("manifest.json").then(function (r) { return r.json(); }).then(function (mf) {
            $("footer-version").textContent = "DGX Cluster Overview \u00b7 v" + mf.version;
        }).catch(function () {});
        $("refresh-btn").addEventListener("click", function () {
            if (refreshTimer) { stopTimer(); startTimer(); } else refresh();
        });
        loadConfig().then(pickCluster).then(function (c) {
            cluster = c;
            document.title = c.name + " - DGX Cluster";
            $("cluster-name").textContent = c.name + " · " + c.user + "@" + c.host;
            console.log("[cluster] \"" + c.name + "\" via " + c.user + "@" + c.host + ", key " + c.key);
            if (IN_SHELL) window.parent.postMessage({ type: "dgx-ready" }, window.location.origin);
            else startTimer();
        }).catch(function (err) {
            block(cleanErr(err));
        });
    });
}

if (typeof module !== "undefined") {
    module.exports = { validate: validate, actionScript: function (k, n, r) {
        var saved = global.window; global.window = { btoa: function (x) { return Buffer.from(x, "binary").toString("base64"); } };
        try { return actionScript(k, n, r); } finally { global.window = saved; } } };
}
