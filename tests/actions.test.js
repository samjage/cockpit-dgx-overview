// Runs the generated action scripts through bash with fake scontrol/kubectl and
// checks the exact argv they receive, including hostile node names and reasons.
const { actionScript } = require("../app.js");
const { execFileSync } = require("child_process");
const assert = require("assert"), fs = require("fs"), os = require("os"), path = require("path");
const bin = path.join(__dirname, "fake-bin-actions");
const canary = path.join(os.tmpdir(), "dgx-action-canary-" + process.pid);
function run(kind, node, reason) {
    return execFileSync("bash", ["-s"], { input: actionScript(kind, node, reason),
        env: Object.assign({}, process.env, { PATH: bin + ":" + process.env.PATH }) }).toString();
}
let out = run("drain", "dgx-01", "bad GPU 3, see ticket #42");
assert.ok(out.includes("[update][nodename=dgx-01][state=drain][reason=bad GPU 3, see ticket #42]"), out);
assert.ok(/@@@DONE 0/.test(out));
out = run("resume", "dgx-01");
assert.ok(out.includes("[update][nodename=dgx-01][state=resume]"), out);
out = run("cordon", "dgx-02");
assert.ok(out.includes("[cordon][dgx-02]"), out);
out = run("uncordon", "dgx-02");
assert.ok(out.includes("[uncordon][dgx-02]"), out);
// hostile input arrives as plain text and runs nothing
const evil = "x'; touch " + canary + "; echo '$(touch " + canary + ")`touch " + canary + "`";
out = run("drain", evil, evil);
assert.ok(!fs.existsSync(canary), "injected command ran!");
assert.ok(out.includes("[nodename=" + evil + "]") && out.includes("[reason=" + evil + "]"), out);
console.log("ALL ACTION TESTS PASSED");
