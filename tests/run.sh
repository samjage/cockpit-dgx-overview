#!/usr/bin/env bash
# Runs the real remote script against fake cmsh/sinfo/squeue/kubectl, then checks the parsers.
set -euo pipefail
cd "$(dirname "$0")"
OUT="$(mktemp)"; trap 'rm -f "$OUT"' EXIT
node -e 'process.stdout.write(require("../model.js").REMOTE_SCRIPT)' |
    { echo "login banner noise"; PATH="$PWD/fake-bin:$PATH" bash -s; } > "$OUT" 2>&1
node parsers.test.js "$OUT"
node actions.test.js
