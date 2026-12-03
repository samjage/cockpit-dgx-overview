#!/usr/bin/env bash
# Install cockpit-dgx-overview for the current user (default) or all users (--system).
#   curl -fsSL https://raw.githubusercontent.com/samjage/cockpit-dgx-overview/main/install.sh | bash
#   curl -fsSL .../install.sh | bash -s -- --system      (needs sudo)
set -euo pipefail
RAW="https://raw.githubusercontent.com/samjage/cockpit-dgx-overview/main"
FILES="manifest.json index.html app.js style.css common.js shell.html shell.js settings.html settings.js model.js overview.html overview.js"
command -v curl >/dev/null || { echo "curl is required"; exit 1; }

if [ "${1:-}" = "--system" ]; then
    DEST="/usr/share/cockpit/dgx-overview"; SUDO="sudo"
else
    DEST="$HOME/.local/share/cockpit/dgx-overview"; SUDO=""
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
for f in $FILES; do curl -fsSL "$RAW/$f" -o "$TMP/$f"; done   # all or nothing
$SUDO mkdir -p "$DEST"
for f in $FILES; do $SUDO cp "$TMP/$f" "$DEST/"; done

CFG="$HOME/.config/cockpit-dgx-overview"
mkdir -p "$CFG"; chmod 700 "$CFG"
if [ ! -f "$CFG/config.json" ]; then
    cat > "$CFG/config.json" <<'JSON'
{
  "clusters": [
    { "name": "my-dgx", "host": "HEAD-NODE-IP", "user": "root", "key": "/home/YOU/.ssh/dgx_my-dgx" }
  ],
  "refreshSeconds": 30
}
JSON
    echo "Created $CFG/config.json - edit it with your head node and key."
fi
echo "Installed to $DEST. Log out of Cockpit and back in to see 'DGX Cluster'."
