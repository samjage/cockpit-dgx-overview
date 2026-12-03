"use strict";

/* Data collection and parsing shared by the cluster page (app.js) and the
   overview (overview.js). Pure functions only: no DOM, no ssh. */

/* ------------------------------------------------------------ remote script
   Runs on the head node under `bash -l -s` (login shell, so BCM's module
   setup is loaded). Output is split into tagged sections:
     @@@SECTION <name>   ...lines...   @@@RC <exit code>                     */
var REMOTE_SCRIPT = String.raw`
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
        "unschedulable":bool(n.get("spec",{}).get("unschedulable")),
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

if (typeof module !== "undefined") {
    module.exports = { REMOTE_SCRIPT: REMOTE_SCRIPT, parseSections: parseSections, splitN: splitN,
        parseDevices: parseDevices, parseHealth: parseHealth, parseMetrics: parseMetrics,
        parseSlurmNodes: parseSlurmNodes, parseSlurmJobs: parseSlurmJobs, parseJsonLines: parseJsonLines,
        buildModel: buildModel, computeHealth: computeHealth, slurmBad: slurmBad, slurmWarn: slurmWarn };
}
