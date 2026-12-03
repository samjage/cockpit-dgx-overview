"use strict";

/* Settings tab (settings.html, loaded by shell.js). Edits config.json:
   clusters [{name, host, user, port, key}] and refreshSeconds. A new cluster is
   only added after an ssh test to its head node succeeds. Private keys are
   never read; only their paths and the public halves are shown. */

/* Detects which tools the head node has. Sent over stdin; nothing user-typed
   is part of it. */
const DETECT_SCRIPT = String.raw`
export PATH="/cm/local/apps/cmd/bin:/cm/local/apps/slurm/current/bin:$PATH"
type module >/dev/null 2>&1 && module load slurm >/dev/null 2>&1
echo "@@@HOST $(hostname)"
for t in cmsh sinfo kubectl; do command -v $t >/dev/null 2>&1 && echo "@@@HAS $t"; done
`;
const TOOL_NAMES = { cmsh: "BCM", sinfo: "Slurm", kubectl: "Kubernetes" };

let home = null;
let work = null;          /* {clusters, refreshSeconds} being edited */
let rowStatus = {};       /* index -> {state, text} */

function $(id) { return document.getElementById(id); }

function esc(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}

function showError(msg) { var b = $("error-box"); b.textContent = msg || ""; b.style.display = msg ? "block" : "none"; }
function addMsg(msg, bad) { var el = $("add-msg"); el.textContent = msg || ""; el.className = "add-msg" + (bad ? " bad" : msg ? " ok" : ""); }
function dirty() { $("save-msg").textContent = "Unsaved changes"; }

/* fixed shell script, user values only as $1..$n */
function sh(script, args) {
    return cockpit.spawn(["sh", "-c", script, "sh"].concat(args || []), { err: "message" })
        .then(function (o) { return o.trim(); });
}

/* ssh test: key readable, connect, detect tools. Resolves {host, tools[]} */
function testCluster(c) {
    var problem = dgxValidate(c);
    if (problem) return Promise.reject(new Error(problem));
    return cockpit.spawn(["test", "-r", c.key], { err: "message" }).catch(function () {
        throw new Error("key not readable: " + c.key);
    }).then(function () {
        var p = cockpit.spawn(dgxSshArgs(c, home, ["bash", "-l", "-s"], 30), { err: "message" });
        p.input(DETECT_SCRIPT);
        return p;
    }).then(function (out) {
        var host = "", tools = [];
        out.split("\n").forEach(function (l) {
            var m = l.match(/^@@@HOST (.*)$/); if (m) host = m[1].trim();
            m = l.match(/^@@@HAS (\w+)$/); if (m && TOOL_NAMES[m[1]]) tools.push(TOOL_NAMES[m[1]]);
        });
        return { host: host, tools: tools };
    });
}

function describe(r) {
    return "OK · " + (r.host || "?") + " · " + (r.tools.length ? r.tools.join(", ") : "no cmsh, sinfo or kubectl found");
}

/* ---- load / save ---- */

function load() {
    return cockpit.user().then(function (u) {
        home = u.home;
        return cockpit.file(dgxConfigPath(home)).read();
    }).then(function (raw) {
        var cfg = raw ? JSON.parse(raw) || {} : {};   /* parse error -> catch, Save disabled */
        work = {
            clusters: (Array.isArray(cfg.clusters) ? cfg.clusters : []).map(function (c) {
                return { name: c.name, host: c.host, user: c.user, port: c.port, key: c.key };
            }),
            refreshSeconds: typeof cfg.refreshSeconds === "number" ? cfg.refreshSeconds : 30,
            overview: cfg.overview !== false,
            overviewSeconds: typeof cfg.overviewSeconds === "number" ? cfg.overviewSeconds : 60,
            actions: cfg.actions === true
        };
        rowStatus = {};
        showError("");
        $("save-btn").disabled = false;
        render();
    }).catch(function (err) {
        showError("Cannot read config.json (" + dgxCleanErr(err) + "). Fix it by hand; Save is disabled so it is not overwritten.");
        $("save-btn").disabled = true;
    });
}

function validateWork() {
    var seen = {};
    for (var i = 0; i < work.clusters.length; i++) {
        var c = work.clusters[i];
        c.name = (c.name || "").trim();
        if (!DGX_NAME_RE.test(c.name)) return "Cluster " + (i + 1) + ": name must be 1-40 letters, digits, '.', '_' or '-'";
        if (seen[c.name]) return "Duplicate cluster name \"" + c.name + "\"";
        seen[c.name] = true;
        var p = dgxValidate(c);
        if (p) return p;
    }
    var r = Number($("refresh-seconds").value);
    if (!(r >= 10 && r <= 600)) return "Refresh must be between 10 and 600 seconds";
    work.refreshSeconds = Math.round(r);
    var o = Number($("overview-seconds").value);
    if (!(o >= 30 && o <= 3600)) return "Overview refresh must be between 30 and 3600 seconds";
    work.overviewSeconds = Math.round(o);
    work.overview = $("overview-on").checked;
    work.actions = $("actions-on").checked;
    return null;
}

/* read-modify-write: only our keys change; anything else in the file survives */
function save() {
    var problem = validateWork();
    if (problem) { $("save-msg").textContent = problem; return Promise.reject(new Error(problem)); }
    var file = cockpit.file(dgxConfigPath(home));
    return file.read().then(function (raw) {
        var cfg = raw ? JSON.parse(raw) || {} : {};
        cfg.clusters = work.clusters.map(function (c) {
            var o = { name: c.name, host: c.host, user: c.user, key: c.key };
            if (c.port && c.port !== 22) o.port = c.port;
            return o;
        });
        cfg.refreshSeconds = work.refreshSeconds;
        cfg.overview = work.overview;
        cfg.overviewSeconds = work.overviewSeconds;
        cfg.actions = work.actions;
        return sh('mkdir -p "$1" && chmod 700 "$1"', [home + DGX_CONFIG_DIR]).then(function () {
            return file.replace(JSON.stringify(cfg, null, 2) + "\n");
        });
    }).then(function () {
        $("save-msg").textContent = "Saved. Reloading tabs...";
        if (window.parent !== window) window.parent.postMessage({ type: "dgx-config-changed" }, window.location.origin);
    }).catch(function (err) {
        $("save-msg").textContent = "Save failed: " + dgxCleanErr(err);
        throw err;
    });
}

/* ---- clusters table ---- */

function render() {
    var tbody = document.querySelector("#clusters-table tbody");
    if (!work.clusters.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="section-empty">No clusters yet. Add one below.</td></tr>';
    } else {
        tbody.innerHTML = "";
        work.clusters.forEach(function (c, i) {
            var st = rowStatus[i] || { state: "unknown", text: "Not tested" };
            var tr = document.createElement("tr");
            tr.innerHTML =
                '<td><input class="name-input" data-i="' + i + '" value="' + esc(c.name) + '"></td>' +
                '<td class="mono">' + esc((c.user || "?") + "@" + (c.host || "?") + (c.port && c.port !== 22 ? ":" + c.port : "")) + "</td>" +
                '<td class="mono">' + esc(c.key || "(none)") + "</td>" +
                '<td><span class="status-dot ' + st.state + '"></span> ' + esc(st.text) + "</td><td>" +
                '<button class="small secondary" data-act="test" data-i="' + i + '">Test</button> ' +
                '<button class="small secondary" data-act="up" data-i="' + i + '"' + (i === 0 ? " disabled" : "") + ">&#x2191;</button> " +
                '<button class="small secondary" data-act="down" data-i="' + i + '"' + (i === work.clusters.length - 1 ? " disabled" : "") + ">&#x2193;</button> " +
                '<button class="small secondary" data-act="forget" data-i="' + i + '" title="Use after a head node is reinstalled">Forget host key</button> ' +
                '<button class="small danger" data-act="remove" data-i="' + i + '">Remove</button></td>';
            tbody.appendChild(tr);
        });
        tbody.querySelectorAll(".name-input").forEach(function (inp) {
            inp.addEventListener("input", function () { work.clusters[+inp.getAttribute("data-i")].name = inp.value; dirty(); });
        });
        tbody.querySelectorAll("button[data-act]").forEach(function (b) {
            b.addEventListener("click", function () { rowAction(b.getAttribute("data-act"), +b.getAttribute("data-i")); });
        });
    }
    $("refresh-seconds").value = work.refreshSeconds;
    $("overview-on").checked = work.overview;
    $("overview-seconds").value = work.overviewSeconds;
    $("actions-on").checked = work.actions;
}

function rowAction(act, i) {
    var c = work.clusters[i];
    if (act === "test") return testRow(i);
    if (act === "forget") return forgetHostKey(c, i);
    if (act === "remove") {
        if (!window.confirm("Remove cluster \"" + c.name + "\" (" + c.user + "@" + c.host + ") from the list?\n\nIts key file is NOT deleted:\n" + c.key)) return;
        work.clusters.splice(i, 1);
    } else if (act === "up" && i > 0) {
        work.clusters.splice(i - 1, 0, work.clusters.splice(i, 1)[0]);
    } else if (act === "down" && i < work.clusters.length - 1) {
        work.clusters.splice(i + 1, 0, work.clusters.splice(i, 1)[0]);
    }
    rowStatus = {};
    dirty();
    render();
}

function testRow(i) {
    rowStatus[i] = { state: "unknown", text: "Testing..." };
    render();
    return testCluster(work.clusters[i]).then(function (r) {
        rowStatus[i] = { state: "ok", text: describe(r) };
    }, function (err) {
        rowStatus[i] = { state: "bad", text: dgxCleanErr(err) };
    }).then(render);
}

/* After a head node is reinstalled its host key changes and ssh refuses it.
   This removes the old key from the plugin's own known_hosts only. */
function forgetHostKey(c, i) {
    var p = dgxValidate(c);
    if (p) { rowStatus[i] = { state: "bad", text: p }; render(); return; }
    var entry = c.port && c.port !== 22 ? "[" + c.host + "]:" + c.port : c.host;
    if (!window.confirm("Forget the saved SSH host key for cluster \"" + c.name + "\" (" + entry + ")?\n\n" +
        "Only do this if you know the head node was reinstalled or its key changed. The next connection will trust whatever key it presents.")) return;
    sh('ssh-keygen -R "$1" -f "$2" >/dev/null 2>&1; rm -f "$2.old"', [entry, dgxKnownHosts(home)]).then(function () {
        rowStatus[i] = { state: "unknown", text: "Host key forgotten · press Test" };
        render();
    });
}

/* ---- add a cluster ---- */

function keyMode() { return document.querySelector('input[name="key-mode"]:checked').value; }

function newKeyPath(name) { return home + "/.ssh/dgx_" + name; }

function scanKeys() {
    /* private keys that have a matching .pub next to them; contents are not read */
    /* "; true": the loop's exit status is its last test, which is false whenever the last file isn't a key pair */
    return sh('for f in "$HOME"/.ssh/*; do [ -f "$f" ] && [ -f "$f.pub" ] && echo "$f"; done; true', []).then(function (out) {
        var keys = out ? out.split("\n").filter(Boolean) : [];
        $("key-select").innerHTML = '<option value="">' + (keys.length ? "(choose a key)" : "(no keys in ~/.ssh)") + "</option>" +
            keys.map(function (k) { return '<option value="' + esc(k) + '">' + esc(k.replace(home, "~")) + "</option>"; }).join("");
    }).catch(function () {
        $("key-select").innerHTML = '<option value="">(could not list ~/.ssh)</option>';
    });
}

function showPubkey(keyPath, c) {
    return sh('cat "$1.pub"', [keyPath]).then(function (pub) {
        $("pubkey").textContent = pub;
        $("copy-cmd").textContent = "ssh-copy-id -i " + keyPath + ".pub" + (c.port && c.port !== 22 ? " -p " + c.port : "") +
            " " + (c.user || "root") + "@" + (c.host || "HEAD-NODE");
        $("pubkey-box").classList.remove("hidden");
    });
}

function formCluster() {
    var c = {
        name: $("add-name").value.trim(),
        host: $("add-host").value.trim(),
        user: $("add-user").value.trim(),
        port: parseInt($("add-port").value, 10) || 22
    };
    c.key = keyMode() === "new" ? (c.name ? newKeyPath(c.name) : "") : ($("key-path").value.trim() || $("key-select").value);
    return c;
}

function generateKey() {
    var c = formCluster();
    if (!DGX_NAME_RE.test(c.name)) { addMsg("Enter a valid name first (it becomes the key file name)", true); return; }
    var path = newKeyPath(c.name);
    sh('[ -e "$1" ] && echo EXISTS || true', [path]).then(function (o) {
        if (o === "EXISTS") { addMsg(path + " already exists; using it as is", false); return; }
        return sh('mkdir -p "$(dirname "$1")" && chmod 700 "$(dirname "$1")" && ssh-keygen -q -t ed25519 -N "" -C "$2" -f "$1"',
            [path, "cockpit-dgx-" + c.name]).then(function () { addMsg("Generated " + path); });
    }).then(function () {
        return showPubkey(path, c);
    }).catch(function (err) { addMsg("Key generation failed: " + dgxCleanErr(err), true); });
}

function addCluster() {
    var c = formCluster();
    if (!DGX_NAME_RE.test(c.name)) { addMsg("Name must be 1-40 letters, digits, '.', '_' or '-', starting with a letter or digit", true); return; }
    if (work.clusters.some(function (x) { return x.name === c.name; })) { addMsg("A cluster named \"" + c.name + "\" already exists", true); return; }
    if (!c.key) { addMsg("Choose a key, enter its path, or generate one", true); return; }
    var problem = dgxValidate(c);
    if (problem) { addMsg(problem, true); return; }
    var btn = $("add-btn");
    btn.disabled = true;
    addMsg("Connecting to " + c.user + "@" + c.host + "...");
    testCluster(c).then(function (r) {
        work.clusters.push(c);
        rowStatus = {};
        rowStatus[work.clusters.length - 1] = { state: "ok", text: describe(r) };
        render();
        addMsg("Added " + c.name + ": " + describe(r) + ". Saving...");
        return save().catch(function (err) {
            addMsg("Added " + c.name + " to the list, but not saved: " + dgxCleanErr(err) +
                ". Fix or remove that entry, then press Save.", true);
        });
    }, function (err) {
        var msg = dgxCleanErr(err).replace(/\.+$/, "");
        if (/permission denied/i.test(msg)) msg += ". Is the public key installed on the head node? (see the ssh-copy-id command above)";
        if (/host key verification failed|REMOTE HOST IDENTIFICATION/i.test(msg)) msg += ". The saved host key does not match; if the head node was reinstalled, use Forget host key";
        addMsg("Not added: " + msg, true);
        if (keyMode() === "new" || $("key-path").value || $("key-select").value) showPubkey(c.key, c).catch(function () {});
    }).catch(function () {}).then(function () { btn.disabled = false; });
}

/* ---- wiring ---- */

document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll('input[name="key-mode"]').forEach(function (r) {
        r.addEventListener("change", function () {
            var isNew = keyMode() === "new";
            $("existing-key-row").classList.toggle("hidden", isNew);
            $("new-key-row").classList.toggle("hidden", !isNew);
            $("pubkey-box").classList.add("hidden");
        });
    });
    $("gen-btn").addEventListener("click", generateKey);
    $("add-btn").addEventListener("click", addCluster);
    $("test-all-btn").addEventListener("click", function () { work.clusters.forEach(function (c, i) { testRow(i); }); });
    $("save-btn").addEventListener("click", function () { save().catch(function () {}); });
    $("revert-btn").addEventListener("click", function () { load(); $("save-msg").textContent = ""; });
    ["refresh-seconds", "overview-seconds", "overview-on", "actions-on"].forEach(function (id) { $(id).addEventListener("change", dirty); });
    load().then(scanKeys);
});
