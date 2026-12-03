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

/* ------------------------------------------------------------ remote script
   Runs on the head node under `bash -l -s` (login shell, so BCM's module
   setup is loaded). Output is split into tagged sections:
     @@@SECTION <name>   ...lines...   @@@RC <exit code>                     */
const REMOTE_SCRIPT = String.raw`
export PATH="/cm/local/apps/cmd/bin:/cm/local/apps/slurm/current/bin:$PATH"
type module >/dev/null 2>&1 && module load slurm >/dev/null 2>&1
sec() { echo "@@@SECTION $1"; }
rc()  { echo "@@@RC $1"; }
echo "@@@BEGIN"

if command -v cmsh >/dev/null 2>&1; then
  DEV="$(cmsh -c 'device; list -d ","' 2>&1)"; R=$?
  sec devices; printf '%s\n' "$DEV"; rc $R
  # failing health checks, only for devices that are not plainly UP
  for h in $(printf '%s\n' "$DEV" | awk -F, '{h=$2; gsub(/ /,"",h); s=$7; for(i=8;i<=NF;i++) s=s","$i; if (h!="" && s !~ /^\[ *UP *\] *$/) print h}'); do
    sec "health $h"
    cmsh -c 'device; use '"$h"'; latesthealthdata -d ","' 2>&1 | awk -F, '{s=$4; gsub(/ /,"",s); if (s!="PASS") print}'
    rc $?
  done
  # GPU metrics for physical nodes
  for h in $(printf '%s\n' "$DEV" | awk -F, '{t=$1; gsub(/ /,"",t); h=$2; gsub(/ /,"",h); if (t=="PhysicalNode") print h}'); do
    sec "gpu $h"
    cmsh -c 'device; use '"$h"'; latestmetricdata -d ","' 2>&1 | grep -E '^(gpu_utilization|gpu_temperature|gpu_power_usage|gpu_mem_used|gpu_mem_total|gpu_ecc_dbe_vol|gpu_xid_error|gpu_hbm_memory_temperature) *,'
    rc $?
  done
fi

if command -v sinfo >/dev/null 2>&1; then
  sec slurm_nodes; sinfo -N -h -o '%N|%T|%P|%G|%C|%m|%e|%E|%H' 2>&1; rc $?
  sec slurm_jobs;  squeue -h -o '%i|%P|%j|%u|%T|%M|%D|%C|%b|%R' 2>&1 | head -n 200; rc $?
fi

if command -v kubectl >/dev/null 2>&1; then
  sec k8s_nodes
  kubectl get nodes -o json --request-timeout=15s 2>&1 | python3 -c '
import json,sys
d=json.load(sys.stdin)
for n in d["items"]:
    c={x["type"]:x["status"] for x in n["status"].get("conditions",[])}
    l=n["metadata"].get("labels",{})
    roles=",".join(k.split("/",1)[1] for k in l if k.startswith("node-role.kubernetes.io/"))
    print(json.dumps({"name":n["metadata"]["name"],"ready":c.get("Ready","Unknown"),"roles":roles,
        "gpu_cap":n["status"].get("capacity",{}).get("nvidia.com/gpu"),
        "gpu_alloc":n["status"].get("allocatable",{}).get("nvidia.com/gpu"),
        "gpu_product":l.get("nvidia.com/gpu.product"),
        "kubelet":n["status"].get("nodeInfo",{}).get("kubeletVersion")}))'
  rc $?
  sec k8s_pods
  kubectl get pods -A -o json --request-timeout=15s 2>&1 | python3 -c '
import json,sys
d=json.load(sys.stdin)
bad=[]
for p in d["items"]:
    ph=p["status"].get("phase"); term=bool(p["metadata"].get("deletionTimestamp"))
    if ph in ("Running","Succeeded") and not term:
        continue
    bad.append({"ns":p["metadata"]["namespace"],"name":p["metadata"]["name"],
        "state":"Terminating" if term else ph,"node":p["spec"].get("nodeName",""),
        "since":p["metadata"].get("deletionTimestamp") or p["metadata"].get("creationTimestamp")})
for b in bad[:50]:
    print(json.dumps(b))
print(json.dumps({"_total":len(bad)}))'
  rc $?
fi
echo "@@@END"
`;

/* ------------------------------------------------------------ parsers (pure) */

function parseSections(text) {
    var out = {}, cur = null, began = false;
    String(text).split("\n").forEach(function (line) {
        if (line === "@@@BEGIN") { began = true; return; }
        if (!began) return;                      /* ignore login banners */
        var m = line.match(/^@@@SECTION (.+)$/);
        if (m) { cur = { lines: [], rc: null }; out[m[1]] = cur; return; }
        m = line.match(/^@@@RC (\d+)$/);
        if (m && cur) { cur.rc = parseInt(m[1], 10); cur = null; return; }
        if (line === "@@@END") { out["@@end"] = { lines: [], rc: 0 }; return; }
        if (cur && line.trim() !== "") cur.lines.push(line);
    });
    return out;
}

/* split on the first n commas; the last field keeps any commas it contains */
function splitN(line, n) {
    var parts = [], rest = line;
    for (var i = 0; i < n; i++) {
        var k = rest.indexOf(",");
        if (k < 0) break;
        parts.push(rest.slice(0, k).trim());
        rest = rest.slice(k + 1);
    }
    parts.push(rest.trim());
    return parts;
}

/* cmsh "device; list -d ," : Type,Hostname,MAC,Category,IP,Network,Status */
function parseDevices(lines) {
    return lines.map(function (l) {
        var f = splitN(l, 6);
        if (f.length < 7) return null;
        var st = f[6].match(/\[\s*([A-Za-z_ ]+?)\s*\](?:\s*,\s*(.*))?/);
        return {
            type: f[0], name: f[1], mac: f[2], category: f[3], ip: f[4], network: f[5],
            state: st ? st[1].toUpperCase() : f[6],
            note: st && st[2] ? st[2].trim() : ""
        };
    }).filter(function (d) { return d && d.name; });
}

/* cmsh "latesthealthdata -d ," : Name,Parameter,Type,Value,Age,...,Info */
function parseHealth(lines) {
    return lines.map(function (l) {
        var f = l.split(",").map(function (s) { return s.trim(); });
        if (f.length < 5 || !f[0]) return null;
        return { check: f[0], param: f[1], kind: f[2], status: f[3], age: f[4], info: f[f.length - 1] || "" };
    }).filter(function (h) { return h && h.status && h.status !== "PASS"; });
}

/* cmsh "latestmetricdata -d ," : Name,Parameter,Class,Value,Age,... */
function parseMetrics(lines) {
    var gpus = {};
    lines.forEach(function (l) {
        var f = l.split(",").map(function (s) { return s.trim(); });
        if (f.length < 4) return;
        var gpu = f[1] || "";
        if (!/^gpu\d+$/.test(gpu)) return;   /* skip BCM's per-node "average" / "total" rows */
        var num = parseFloat(String(f[3]).replace(/[^0-9.\-eE]/g, " ").trim().split(/\s+/)[0]);
        var g = gpus[gpu] || (gpus[gpu] = { gpu: gpu });
        g[f[0]] = { raw: f[3], value: isNaN(num) ? null : num, age: f[4] || "" };
    });
    return Object.keys(gpus).sort(function (a, b) {
        return (parseInt(a.replace(/\D/g, ""), 10) || 0) - (parseInt(b.replace(/\D/g, ""), 10) || 0);
    }).map(function (k) { return gpus[k]; });
}

/* sinfo -N -o '%N|%T|%P|%G|%C|%m|%e|%E|%H' */
function parseSlurmNodes(lines) {
    return lines.map(function (l) {
        var f = l.split("|");
        if (f.length < 8) return null;
        return { name: f[0], state: f[1], partition: f[2], gres: f[3], cpus: f[4],
                 mem: f[5], freeMem: f[6], reason: f[7] === "none" ? "" : f[7], since: f[8] || "" };
    }).filter(Boolean);
}

/* squeue -o '%i|%P|%j|%u|%T|%M|%D|%C|%b|%R' */
function parseSlurmJobs(lines) {
    return lines.map(function (l) {
        var f = l.split("|");
        if (f.length < 10) return null;
        return { id: f[0], partition: f[1], name: f[2], user: f[3], state: f[4], time: f[5],
                 nodes: f[6], cpus: f[7], gres: f[8], where: f[9] };
    }).filter(Boolean);
}

function parseJsonLines(lines) {
    var out = [];
    lines.forEach(function (l) { try { out.push(JSON.parse(l)); } catch (e) { /* skip noise */ } });
    return out;
}

/* Everything the page needs, from one ssh run. A section that is absent means
   that tool is not installed, so its panel stays hidden. */
function buildModel(text) {
    var s = parseSections(text);
    var m = { complete: !!s["@@end"], devices: null, health: {}, gpus: {}, slurmNodes: null,
              slurmJobs: null, k8sNodes: null, k8sPods: null, errors: [] };
    function sectionErr(name, sec) {
        if (sec && sec.rc && sec.rc !== 0 && sec.lines.length) m.errors.push(name + ": " + sec.lines[sec.lines.length - 1]);
    }
    if (s.devices) {
        if (s.devices.rc === 0) m.devices = parseDevices(s.devices.lines);
        else sectionErr("cmsh", s.devices);
    }
    Object.keys(s).forEach(function (k) {
        var h = k.match(/^health (.+)$/);
        if (h) m.health[h[1]] = parseHealth(s[k].lines);
        var g = k.match(/^gpu (.+)$/);
        if (g) m.gpus[g[1]] = parseMetrics(s[k].lines);
    });
    if (s.slurm_nodes) {
        if (s.slurm_nodes.rc === 0) m.slurmNodes = parseSlurmNodes(s.slurm_nodes.lines);
        else sectionErr("sinfo", s.slurm_nodes);
    }
    if (s.slurm_jobs && s.slurm_jobs.rc === 0) m.slurmJobs = parseSlurmJobs(s.slurm_jobs.lines);
    if (s.k8s_nodes) m.k8sNodes = parseJsonLines(s.k8s_nodes.lines);
    if (s.k8s_pods) {
        var pods = parseJsonLines(s.k8s_pods.lines);
        var tot = pods.find(function (p) { return p._total !== undefined; });
        m.k8sPods = pods.filter(function (p) { return p._total === undefined; });
        m.k8sPodsTotal = tot ? tot._total : m.k8sPods.length;
    }
    return m;
}

function slurmBad(st) { return /down|fail|not_responding|\*$/i.test(st) && !/drain/i.test(st) || /^fail/i.test(st); }
function slurmWarn(st) { return /drain|maint|reserved|planned/i.test(st); }

function computeHealth(m) {
    var bad = [], warn = [];
    if (m.devices) {
        var down = m.devices.filter(function (d) { return d.state !== "UP"; });
        if (down.length) bad.push(down.length + " node" + (down.length === 1 ? "" : "s") + " down in BCM (" +
            down.map(function (d) { return d.name; }).join(", ") + ")");
        var failing = 0;
        Object.keys(m.health).forEach(function (h) {
            var dev = m.devices.find(function (d) { return d.name === h; });
            if (dev && dev.state === "UP") failing += m.health[h].length;
        });
        if (failing) warn.push(failing + " failing health check" + (failing === 1 ? "" : "s"));
    }
    Object.keys(m.gpus).forEach(function (h) {
        /* GPU numbers from a node that is not UP are stale; don't alarm on them */
        var dev = (m.devices || []).find(function (d) { return d.name === h; });
        if (dev && dev.state !== "UP") return;
        m.gpus[h].forEach(function (g) {
            if (g.gpu_ecc_dbe_vol && g.gpu_ecc_dbe_vol.value > 0) bad.push(h + " " + g.gpu + ": uncorrectable ECC errors");
            if (g.gpu_xid_error && g.gpu_xid_error.value > 0) warn.push(h + " " + g.gpu + ": XID " + g.gpu_xid_error.raw);
        });
    });
    if (m.slurmNodes) {
        var sb = m.slurmNodes.filter(function (n) { return slurmBad(n.state); });
        var sw = m.slurmNodes.filter(function (n) { return !slurmBad(n.state) && slurmWarn(n.state); });
        if (sb.length) bad.push(sb.length + " Slurm node" + (sb.length === 1 ? "" : "s") + " down");
        if (sw.length) warn.push(sw.length + " Slurm node" + (sw.length === 1 ? "" : "s") + " drained");
    }
    if (m.k8sNodes) {
        var nr = m.k8sNodes.filter(function (n) { return n.ready !== "True"; });
        if (nr.length) bad.push(nr.length + " Kubernetes node" + (nr.length === 1 ? "" : "s") + " not ready");
    }
    if (m.k8sPodsTotal) warn.push(m.k8sPodsTotal + " pod" + (m.k8sPodsTotal === 1 ? "" : "s") + " not running");
    if (!m.complete) warn.push("collection did not finish; some data may be missing");
    if (bad.length) return { state: "bad", title: "Cluster needs attention", issues: bad.concat(warn) };
    if (warn.length) return { state: "warn", title: "Healthy with warnings", issues: warn };
    return { state: "ok", title: "Cluster healthy", issues: [] };
}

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
                (n.since && n.reason ? ' <span class="hint">since ' + esc(n.since.replace("T", " ")) + "</span>" : "") + "</td></tr>";
        }).join(""), 6, "No Slurm nodes");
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
                "</span></td><td>" + esc(n.roles || "-") + "</td><td>" + esc(n.gpu_cap ? (n.gpu_alloc || "0") + " / " + n.gpu_cap : "-") +
                "</td><td>" + esc(n.gpu_product || "-") + "</td><td>" + esc(n.kubelet || "") + "</td></tr>";
        }).join(""), 6, "No nodes");
        rows("k8s-pods-table", (m.k8sPods || []).map(function (p) {
            return "<tr><td>" + esc(p.ns) + "</td><td>" + esc(p.name) + '</td><td><span class="badge ' + badgeFor(p.state) + '">' +
                esc(p.state) + "</span></td><td>" + esc(p.node || "-") + "</td><td>" + esc((p.since || "").replace("T", " ").replace("Z", "")) + "</td></tr>";
        }).join("") + (m.k8sPodsTotal > m.k8sPods.length ? '<tr><td colspan="5" class="hint">Showing ' + m.k8sPods.length +
            " of " + m.k8sPodsTotal + ". Full list on the head node: kubectl get pods -A --field-selector=status.phase!=Running</td></tr>" : ""), 5, "All pods running");
    }

    /* Cockpit's CSP blocks inline style="", so sizes are set through the DOM */
    document.querySelectorAll("[data-pct]").forEach(function (el) {
        el.style.width = el.getAttribute("data-pct") + "%";
    });
    if (m.errors.length) showError(m.errors.join(" · "));
}

/* ------------------------------------------------------------ refresh loop */

function refresh() {
    if (blocked || inflight || paused) return;
    inflight = true;
    lastStart = Date.now();
    $("status-msg").textContent = "Refreshing...";
    collect().then(function (out) {
        showError("");
        var m = buildModel(out);
        if (!m.devices && !m.slurmNodes && !m.k8sNodes) {
            showError("Connected to " + cluster.host + " but found no cmsh, sinfo or kubectl there.");
        }
        render(m);
        lastUpdated = new Date();
        $("status-msg").textContent = "";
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
        $("status-msg").textContent = "";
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
    if (lastUpdated) parts.push("Updated " + lastUpdated.toLocaleTimeString());
    if (refreshTimer && lastStart) parts.push("next refresh in " + Math.max(0, Math.ceil((lastStart + refreshMs - Date.now()) / 1000)) + "s");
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
    module.exports = { REMOTE_SCRIPT: REMOTE_SCRIPT, parseSections: parseSections, splitN: splitN,
        parseDevices: parseDevices, parseHealth: parseHealth, parseMetrics: parseMetrics,
        parseSlurmNodes: parseSlurmNodes, parseSlurmJobs: parseSlurmJobs, buildModel: buildModel,
        computeHealth: computeHealth, validate: validate, slurmBad: slurmBad };
}
