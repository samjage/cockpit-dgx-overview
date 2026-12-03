"use strict";

/* Shared by every page (index, shell, settings). The ssh command line is built
   ONLY here, from config values that dgxValidate() has checked, so there is a
   single place to review what can reach a head node. */

var DGX_CONFIG_DIR = "/.config/cockpit-dgx-overview";
var DGX_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function dgxConfigPath(home) { return home + DGX_CONFIG_DIR + "/config.json"; }
function dgxKnownHosts(home) { return home + DGX_CONFIG_DIR + "/known_hosts"; }

/* Values that become ssh arguments: refuse anything that could be read as an option. */
function dgxValidate(c) {
    if (!c || typeof c.name !== "string" || !c.name.trim()) return "cluster has no name";
    if (typeof c.host !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.\-:]*$/.test(c.host)) return "cluster \"" + c.name + "\" has an invalid host";
    if (typeof c.user !== "string" || !/^[A-Za-z_][A-Za-z0-9_.\-]*$/.test(c.user)) return "cluster \"" + c.name + "\" has an invalid user";
    if (typeof c.key !== "string" || c.key.charAt(0) !== "/" || /[\s]/.test(c.key)) return "cluster \"" + c.name + "\" needs an absolute key path without spaces";
    if (c.port !== undefined && !(Number.isInteger(c.port) && c.port > 0 && c.port < 65536)) return "cluster \"" + c.name + "\" has an invalid port";
    return null;
}

/* argv for: ssh to the cluster's head node and run `remote` (an array of words).
   accept-new: trust a head node on first contact, refuse a changed key. */
function dgxSshArgs(c, home, remote, timeoutS) {
    return ["timeout", String(timeoutS || 90), "ssh",
        "-i", c.key, "-p", String(c.port || 22),
        "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "UserKnownHostsFile=" + dgxKnownHosts(home),
        "-o", "LogLevel=ERROR",
        "--", c.user + "@" + c.host].concat(remote);
}

/* last meaningful line of an error */
function dgxCleanErr(err) {
    var lines = (err && err.message ? err.message : String(err)).split("\n")
        .map(function (l) { return l.trim(); }).filter(Boolean);
    return (lines[lines.length - 1] || "error").slice(0, 300);
}

if (typeof module !== "undefined") {
    module.exports = { DGX_CONFIG_DIR: DGX_CONFIG_DIR, DGX_NAME_RE: DGX_NAME_RE, dgxConfigPath: dgxConfigPath,
        dgxKnownHosts: dgxKnownHosts, dgxValidate: dgxValidate, dgxSshArgs: dgxSshArgs, dgxCleanErr: dgxCleanErr };
}
