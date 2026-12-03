"use strict";

/* "All clusters" tab: one read-only card per cluster. Each card's data comes
   from an ssh run built from THAT cluster's config entry only (dgxSshArgs with
   its own key), parsed by the same model.js as the cluster tabs. No actions. */

const VIEW_KEY = "dgx-overview-view";
const IN_SHELL = new URLSearchParams(window.location.search).get("shell") === "1" && window.parent !== window;

let home = null;
let clusters = [];
let results = {};       /* name -> {model, health, error, checked} */
let inflight = {};
let intervalMs = 60000;
let timer = null;
let paused = IN_SHELL;
let lastStart = null, lastUpdated = null;

function $(id) { return document.getElementById(id); }
function esc(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}
function plural(n, w) { return n + " " + w + (n === 1 ? "" : "s"); }

/* ---- data ---- */

function fetchCluster(c) {
    var r = { name: c.name, checked: new Date(), error: null, model: null };
    var problem = dgxValidate(c);
    if (problem) { r.error = problem; return Promise.resolve(r); }
    return cockpit.spawn(["test", "-r", c.key], { err: "message" }).catch(function () {
        throw new Error("key not readable: " + c.key);
    }).then(function () {
        var p = cockpit.spawn(dgxSshArgs(c, home, ["bash", "-l", "-s"], 90), { err: "message" });
        p.input(REMOTE_SCRIPT);
        return p;
    }).then(function (out) {
        r.model = buildModel(out);
        return r;
    }).catch(function (err) {
        r.error = dgxCleanErr(err);
        return r;
    });
}

/* numbers a card and the CSV need, from one model */
function summarize(m) {
    var s = { nodesUp: null, nodesTotal: null, down: [], gpusTotal: 0, gpusLive: 0, hottest: null, ecc: 0, xid: 0,
              slurmUsable: null, slurmDrained: 0, slurmDown: 0, slurmTotal: null, jobsRun: null, jobsPend: null,
              k8sReady: null, k8sTotal: null, k8sCordoned: 0, pods: null, failing: [] };
    if (m.devices) {
        s.nodesTotal = m.devices.length;
        s.nodesUp = m.devices.filter(function (d) { return d.state === "UP"; }).length;
        s.down = m.devices.filter(function (d) { return d.state !== "UP"; }).map(function (d) { return d.name; });
    }
    Object.keys(m.gpus).forEach(function (n) {
        var dev = (m.devices || []).find(function (d) { return d.name === n; });
        var live = !dev || dev.state === "UP";
        m.gpus[n].forEach(function (g) {
            s.gpusTotal++;
            if (!live) return;          /* stale numbers from a down node don't count */
            s.gpusLive++;
            var t = g.gpu_temperature ? g.gpu_temperature.value : null;
            if (t !== null && (s.hottest === null || t > s.hottest)) s.hottest = t;
            /* each GPU counted once: ECC beats XID beats healthy */
            if (g.gpu_ecc_dbe_vol && g.gpu_ecc_dbe_vol.value > 0) s.ecc++;
            else if (g.gpu_xid_error && g.gpu_xid_error.value > 0) s.xid++;
        });
    });
    if (m.slurmNodes) {
        s.slurmTotal = m.slurmNodes.length;
        s.slurmDown = m.slurmNodes.filter(function (n) { return slurmBad(n.state); }).length;
        s.slurmDrained = m.slurmNodes.filter(function (n) { return !slurmBad(n.state) && slurmWarn(n.state); }).length;
        s.slurmUsable = s.slurmTotal - s.slurmDown - s.slurmDrained;
    }
    if (m.slurmJobs) {
        s.jobsRun = m.slurmJobs.filter(function (j) { return j.state === "RUNNING"; }).length;
        s.jobsPend = m.slurmJobs.filter(function (j) { return j.state === "PENDING"; }).length;
    }
    if (m.k8sNodes) {
        s.k8sTotal = m.k8sNodes.length;
        s.k8sReady = m.k8sNodes.filter(function (n) { return n.ready === "True"; }).length;
        s.k8sCordoned = m.k8sNodes.filter(function (n) { return n.unschedulable; }).length;
    }
    if (m.k8sPods) s.pods = m.k8sPodsTotal || 0;
    Object.keys(m.health).forEach(function (n) {
        var dev = (m.devices || []).find(function (d) { return d.name === n; });
        if (dev && dev.state === "UP") m.health[n].forEach(function (h) { s.failing.push(n + ": " + h.check + (h.info ? " (" + h.info + ")" : "")); });
    });
    return s;
}

/* ---- rendering ---- */

function segBar(title, parts) {
    var total = parts.reduce(function (a, p) { return a + p.n; }, 0);
    var html = '<div class="ov-seg"><div class="ov-seg-head"><span class="label">' + esc(title) + '</span><span class="ov-seg-total">' + total + "</span></div>" +
        '<div class="ov-seg-bar" role="img" aria-label="' + esc(title + ": " + parts.map(function (p) { return p.n + " " + p.label; }).join(", ")) + '">';
    if (!total) html += '<span class="ov-seg-part empty" data-flex="1"></span>';
    parts.forEach(function (p) { if (p.n) html += '<span class="ov-seg-part ' + p.cls + '" data-flex="' + p.n + '" title="' + esc(p.n + " " + p.label) + '"></span>'; });
    return html + '</div><div class="ov-seg-legend">' + parts.map(function (p) {
        return '<span class="' + (p.n ? "" : "zero") + '"><i class="sw ' + p.cls + '"></i>' + p.n + " " + esc(p.label) + "</span>";
    }).join("") + "</div></div>";
}

function info(k, v) { return '<div class="ov-info-row"><span class="k">' + esc(k) + '</span><span class="v">' + esc(v) + "</span></div>"; }

function buildCards() {
    var root = $("ov-cards");
    root.innerHTML = clusters.length ? "" : '<div class="hint">No clusters configured. Add some in Settings.</div>';
    clusters.forEach(function (c) {
        var card = document.createElement("section");
        card.className = "ov-card";
        card.setAttribute("data-cluster", c.name);
        card.innerHTML = '<div class="health-hero"><span class="health-dot"></span><div><div class="health-title">' + esc(c.name) + " · checking...</div></div></div>";
        card.addEventListener("click", function () {
            if (IN_SHELL) window.parent.postMessage({ type: "dgx-open-tab", name: c.name }, window.location.origin);
        });
        root.appendChild(card);
    });
}

function renderCard(c, r) {
    var card = null;
    document.querySelectorAll(".ov-card").forEach(function (el) { if (el.getAttribute("data-cluster") === c.name) card = el; });
    if (!card) return;
    var h = r.error ? { state: "bad", title: "Unreachable", issues: [r.error] } : computeHealth(r.model);
    var html = '<div class="health-hero ' + h.state + '"><span class="health-dot"></span><div><div class="health-title">' +
        esc(c.name) + " · " + esc(h.title) + '</div><div class="health-sub">' + esc(h.issues.join(" · ") || "All nodes up · no failing checks") + "</div></div></div>";
    if (!r.error) {
        var m = r.model, s = summarize(m);
        html += '<div class="ov-body"><div class="ov-col ov-info">' +
            info("Head node", c.user + "@" + c.host) +
            info("Stack", [m.devices ? "BCM" : null, m.slurmNodes ? "Slurm" : null, m.k8sNodes ? "Kubernetes" : null].filter(Boolean).join(", ") || "-") +
            info("Hottest GPU", s.hottest === null ? "-" : s.hottest + " C") +
            info("Jobs running / pending", s.jobsRun === null ? "-" : s.jobsRun + " / " + s.jobsPend) +
            "</div><div class=\"ov-col ov-charts\">";
        if (m.devices) html += segBar("Nodes (BCM)", [{ n: s.nodesUp, label: "up", cls: "ok" }, { n: s.nodesTotal - s.nodesUp, label: "down", cls: "bad" }]);
        if (s.gpusTotal) html += segBar("GPUs", [
            { n: s.gpusLive - s.ecc - s.xid, label: "healthy", cls: "ok" },
            { n: s.xid, label: "XID", cls: "warn" }, { n: s.ecc, label: "ECC errors", cls: "bad" },
            { n: s.gpusTotal - s.gpusLive, label: "no live data", cls: "info" }]);
        if (m.slurmNodes) html += segBar("Slurm nodes", [{ n: s.slurmUsable, label: "usable", cls: "ok" }, { n: s.slurmDrained, label: "drained", cls: "warn" }, { n: s.slurmDown, label: "down", cls: "bad" }]);
        if (m.k8sNodes) html += segBar("Kubernetes nodes", [{ n: s.k8sReady - s.k8sCordoned > 0 ? s.k8sReady - s.k8sCordoned : 0, label: "ready", cls: "ok" },
            { n: s.k8sCordoned, label: "cordoned", cls: "warn" }, { n: s.k8sTotal - s.k8sReady, label: "not ready", cls: "bad" }]);
        html += '</div><div class="ov-col ov-detail">';
        if (m.devices) {
            html += '<div class="label">Nodes</div><div class="ov-chips">' + m.devices.map(function (d) {
                return '<span class="badge ' + (d.state === "UP" ? "ready" : "notready") + '" title="' + esc(d.name + " · " + d.type + " · " + (d.category || "-") + " · " + d.state + (d.note ? ", " + d.note : "")) + '">' +
                    esc(d.name) + (d.state === "UP" ? "" : " · " + d.state) + "</span>";
            }).join("") + "</div>";
        }
        if (s.failing.length) html += '<div class="label ov-gap">Failing checks</div><ul class="ov-list">' +
            s.failing.slice(0, 5).map(function (f) { return "<li>" + esc(f) + "</li>"; }).join("") + (s.failing.length > 5 ? "<li>+" + (s.failing.length - 5) + " more</li>" : "") + "</ul>";
        if (s.pods) html += '<div class="label ov-gap">Kubernetes</div><div class="hint">' + plural(s.pods, "pod") + " not running</div>";
        html += "</div></div>";
    }
    html += '<div class="hint ov-meta">checked ' + r.checked.toLocaleTimeString() + " · click to open " + esc(c.name) + "</div>";
    card.className = "ov-card " + h.state;
    card.innerHTML = html;
    /* Cockpit's CSP blocks inline style="", so bar sizes are set through the DOM */
    card.querySelectorAll("[data-flex]").forEach(function (el) { el.style.flexGrow = el.getAttribute("data-flex"); el.style.flexBasis = "0"; });
}

function updateSub() {
    var n = { ok: 0, warn: 0, bad: 0 };
    Object.keys(results).forEach(function (k) {
        var r = results[k];
        n[r.error ? "bad" : computeHealth(r.model).state]++;
    });
    $("ov-sub").textContent = plural(clusters.length, "cluster") +
        (Object.keys(results).length ? " · " + n.ok + " healthy, " + n.warn + " with warnings, " + n.bad + " need attention" : "") +
        " · refreshes every " + Math.round(intervalMs / 1000) + "s while this tab is open";
}

/* ---- refresh loop ---- */

function refreshAll() {
    if (paused) return;
    lastStart = Date.now();
    clusters.forEach(function (c) {
        if (inflight[c.name]) return;
        inflight[c.name] = true;
        fetchCluster(c).then(function (r) {
            results[c.name] = r;
            renderCard(c, r);
            lastUpdated = new Date();
        }).then(function () { inflight[c.name] = false; updateSub(); tickClock(); });
    });
}
function start() { if (paused || timer) return; refreshAll(); timer = window.setInterval(refreshAll, intervalMs); tickClock(); }
function stop() { if (timer) { window.clearInterval(timer); timer = null; } tickClock(); }

function tickClock() {
    var el = $("refresh-clock"), parts = [];
    if (lastUpdated) parts.push("Updated " + lastUpdated.toLocaleTimeString());
    if (timer && lastStart) parts.push("next refresh in " + Math.max(0, Math.ceil((lastStart + intervalMs - Date.now()) / 1000)) + "s");
    else if (clusters.length) parts.push("auto-refresh paused");
    el.textContent = parts.join(" · ");
}

window.addEventListener("message", function (e) {
    if (!IN_SHELL || e.source !== window.parent || e.origin !== window.location.origin || !e.data) return;
    if (e.data.type === "dgx-pause") { paused = true; stop(); }
    else if (e.data.type === "dgx-resume") { paused = false; start(); }
});

/* ---- export ---- */

function csvCell(v) {
    var s = v === undefined || v === null ? "" : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s;   /* no spreadsheet formula injection */
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function exportCsv() {
    var head = ["cluster", "head_node", "status", "issues", "nodes_up", "nodes_total", "down_nodes", "gpus_live", "gpus_total",
        "hottest_gpu_c", "gpus_ecc_errors", "gpus_xid", "slurm_usable", "slurm_drained", "slurm_down", "jobs_running", "jobs_pending",
        "k8s_ready", "k8s_total", "k8s_cordoned", "pods_not_running", "failing_checks", "checked"];
    var rows = clusters.map(function (c) {
        var r = results[c.name] || { error: "not checked yet", checked: null };
        if (r.error) return [c.name, c.user + "@" + c.host, "bad", r.error].concat(new Array(18).fill(""), [r.checked ? r.checked.toISOString() : ""]);
        var h = computeHealth(r.model), s = summarize(r.model);
        return [c.name, c.user + "@" + c.host, h.state, h.issues.join("; "), s.nodesUp, s.nodesTotal, s.down.join(" "), s.gpusLive, s.gpusTotal,
            s.hottest, s.ecc, s.xid, s.slurmUsable, s.slurmDrained, s.slurmDown, s.jobsRun, s.jobsPend, s.k8sReady, s.k8sTotal,
            s.k8sCordoned, s.pods, s.failing.join("; "), r.checked.toISOString()];
    });
    var csv = [head].concat(rows).map(function (row) { return row.map(csvCell).join(","); }).join("\n") + "\n";
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "dgx-clusters-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-") + ".csv";
    document.body.appendChild(a); a.click(); a.remove();
    window.setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
}

function setView(v) {
    $("ov-cards").className = "ov-cards " + (v === "grid" ? "grid" : "rows");
    document.querySelectorAll("[data-view]").forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-view") === v); });
    try { window.localStorage.setItem(VIEW_KEY, v); } catch (e) { /* storage unavailable */ }
}

/* ---- start ---- */

window.setInterval(tickClock, 1000);
document.addEventListener("DOMContentLoaded", function () {
    $("ov-refresh-btn").addEventListener("click", function () {
        if (timer) { stop(); start(); } else { var was = paused; paused = false; refreshAll(); paused = was; }
    });
    $("ov-csv-btn").addEventListener("click", exportCsv);
    $("ov-pdf-btn").addEventListener("click", function () { window.print(); });
    document.querySelectorAll("[data-view]").forEach(function (b) { b.addEventListener("click", function () { setView(b.getAttribute("data-view")); }); });
    var v = "rows"; try { v = window.localStorage.getItem(VIEW_KEY) || "rows"; } catch (e) { /* storage unavailable */ }
    setView(v);
    cockpit.user().then(function (u) {
        home = u.home;
        return cockpit.file(dgxConfigPath(home)).read();
    }).then(function (raw) {
        var cfg = raw ? JSON.parse(raw) || {} : {};
        var seen = {};
        clusters = (Array.isArray(cfg.clusters) ? cfg.clusters : []).filter(function (c) {
            if (!c || typeof c.name !== "string" || !c.name.trim() || seen[c.name]) return false;
            return (seen[c.name] = true);
        });
        if (typeof cfg.overviewSeconds === "number" && cfg.overviewSeconds >= 30 && cfg.overviewSeconds <= 3600) intervalMs = Math.round(cfg.overviewSeconds) * 1000;
        buildCards(); updateSub();
        if (IN_SHELL) window.parent.postMessage({ type: "dgx-ready" }, window.location.origin);
        else { paused = false; start(); }
    }).catch(function (err) { $("ov-sub").textContent = "Cannot read config.json: " + dgxCleanErr(err); });
});
