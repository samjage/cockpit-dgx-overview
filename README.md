# cockpit-dgx-overview

![Release](https://img.shields.io/github/v/tag/samjage/cockpit-dgx-overview?label=release&sort=semver)
![License](https://img.shields.io/github/license/samjage/cockpit-dgx-overview)
![Cockpit](https://img.shields.io/badge/cockpit-%E2%89%A5286-informational)
![Last commit](https://img.shields.io/github/last-commit/samjage/cockpit-dgx-overview)

A [Cockpit](https://cockpit-project.org/) plugin that gives you an
at-a-glance view of one or more NVIDIA DGX clusters managed by Base Command
Manager — node status and failing health checks, per-GPU utilization,
temperature, power, ECC and XID errors, Slurm nodes and jobs, and Kubernetes
nodes and pods. Each cluster gets its own isolated tab, with an
**All clusters** overview and a **Settings** tab for adding clusters.
Optional node actions: Slurm drain/resume and Kubernetes cordon/uncordon.

<p align="center">
  <img src="screenshots/cluster-tab.png" alt="Cluster tab: health, summary cards, BCM nodes and failing checks" width="100%"><br><br>
  <img src="screenshots/cluster-tab-gpus.png" alt="Cluster tab: per-GPU metrics and Slurm nodes" width="100%"><br><br>
  <img src="screenshots/cluster-tab-lower.png" alt="Cluster tab: Slurm jobs, Kubernetes nodes and pods not running" width="100%"><br><br>
  <img src="screenshots/all-clusters.png" alt="All clusters overview" width="100%"><br><br>
  <img src="screenshots/settings.png" alt="Settings: clusters, add a cluster, display" width="100%">
</p>

The screenshots are from a lab cluster in the middle of a real outage, which
is the point: the plugin is showing two DGX B200 nodes down in BCM and Slurm,
an unhealthy etcd member, an InfiniBand port (`ibp94s0`) down, and 147
Kubernetes pods stuck Pending, Failed or Terminating. Because the DGXs are
down, their GPU rows are BCM's last samples, greyed out with their age and
excluded from the health verdict. Hostnames and IPs are redacted.

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Install](#install)
  - [Manual install (review first)](#manual-install-review-first)
- [Adding a cluster](#adding-a-cluster)
- [Node actions](#node-actions)
- [Configuration](#configuration)
- [Uninstall](#uninstall)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Features

| | |
|---|---|
| **Multiple clusters** | One tab per cluster, each isolated with its own SSH key; status dot per tab; hidden tabs paused |
| **All clusters overview** | Read-only card per cluster: health, BCM nodes, GPUs, Slurm and Kubernetes node states, jobs, failing checks; rows or grid; CSV export and Print / PDF |
| **Cluster health hero** | Red, amber or green with the reasons: nodes down, Slurm nodes down or drained, Kubernetes nodes not ready, failing health checks, GPU ECC/XID errors |
| **BCM nodes** | Type, category, IP, status, and each failing health check with its message and age |
| **GPUs** | Per GPU: utilization, memory, temperature, power, ECC double-bit errors, XID, from BCM's GPU sampler |
| **Slurm** | Node states with reason and since-when, partitions, GRES, CPUs; running and pending jobs |
| **Kubernetes** | Node readiness, GPU capacity and model, cordon state; pods not running (Pending, Failed, Terminating) |
| **Node actions** | Slurm drain (with reason) / resume, Kubernetes cordon / uncordon; off by default |
| **Stale-data handling** | GPU numbers from a node that is down are greyed out with their age and never raise alarms |
| **Auto-hide** | Panels for Slurm or Kubernetes stay hidden when the head node doesn't run them |
| **Auto-refresh** | Every 30 seconds by default (configurable) while the tab is visible, with a "next refresh in" countdown |

## How it works

Cockpit runs on any Linux host, for example an Ubuntu VM next to the
cluster. For each refresh the plugin makes **one SSH connection** to the
cluster's head node with that cluster's own key and sends a fixed, read-only
script over stdin. The script runs `cmsh`, `sinfo`/`squeue` and `kubectl` on
the head node and returns tagged sections that the page parses.

- Nothing typed in the browser becomes part of the remote command line.
- Unknown cluster, invalid config values or an unreadable key: the page shows
  an error and runs nothing.
- Host keys are kept in the plugin's own `known_hosts`. A new head node is
  trusted on first connect; a changed key is always refused until you choose
  **Forget host key** in Settings.

## Requirements

- Cockpit 286 or later and `ssh` on the host running the plugin.
- On each head node: `bash`, `python3`, `base64`, and whichever of `cmsh`
  (Base Command Manager), `sinfo`/`squeue`/`scontrol` (Slurm) and `kubectl`
  the cluster uses.
- Tested against the output formats of BCM 11.0, Slurm 25.05 and
  Kubernetes 1.35 on DGX B200 nodes.

## Install

For your user only:

```bash
curl -fsSL https://raw.githubusercontent.com/samjage/cockpit-dgx-overview/main/install.sh | bash
```

For all users of the host (needs sudo):

```bash
curl -fsSL https://raw.githubusercontent.com/samjage/cockpit-dgx-overview/main/install.sh | bash -s -- --system
```

Then **log out of Cockpit and back in**; Cockpit only picks up new plugin files
at login. **DGX Cluster** appears in the menu.

### Manual install (review first)

If you'd rather not pipe a script into your shell, clone the repository, read
what will run, and copy the files yourself:

```bash
git clone https://github.com/samjage/cockpit-dgx-overview.git
cd cockpit-dgx-overview
git checkout v0.3.0            # pin a release

# What runs where:
#   model.js   REMOTE_SCRIPT, the read-only script sent to each head node
#   app.js     actionScript(), the only commands that change anything (off by default)
#   common.js  dgxSshArgs(), the only place the ssh command line is built
less model.js app.js common.js

tests/run.sh                    # optional: needs Node.js and bash, no cluster

mkdir -p ~/.local/share/cockpit/dgx-overview
cp manifest.json *.html *.js style.css ~/.local/share/cockpit/dgx-overview/
```

The plugin is plain HTML and JavaScript with no build step or dependencies, so
the files you read are the files that run. `install.sh` does the same copy and
creates an empty `~/.config/cockpit-dgx-overview/config.json`.

## Adding a cluster

Open **DGX Cluster → ⚙ Settings**:

1. Enter a name, the head node's address, the SSH user and port.
2. Pick an existing key from `~/.ssh`, or let Settings generate one
   (`~/.ssh/dgx_<name>`, ed25519). It shows the exact `ssh-copy-id` command
   to install the public key on the head node.
3. **Test and add.** The cluster is only added once an SSH test succeeds; the
   test also shows which of BCM, Slurm and Kubernetes the head node has.

Settings can also rename, reorder and remove clusters (the key file is kept),
test one or all, and forget a head node's host key after a reinstall.

## Node actions

Enable in Settings ("Allow node actions"). The cluster tabs then show:

- **Slurm**: Drain (asks for a reason) or Resume, per node
- **Kubernetes**: Cordon or Uncordon, per node

Every action asks for confirmation naming the cluster, its head node and the
node, and only targets a node the cluster just reported. The node name and
reason are sent base64-encoded inside a fixed script, so no typed text can run
as a command on the head node. With a non-root SSH user, Slurm actions need
passwordless sudo for `scontrol`.

## Configuration

Settings writes `~/.config/cockpit-dgx-overview/config.json`:

```json
{
  "clusters": [
    { "name": "lab-dgx", "host": "192.0.2.10", "user": "root", "key": "/home/YOU/.ssh/dgx_lab-dgx" },
    { "name": "prod-dgx", "host": "192.0.2.20", "user": "ops", "port": 2222, "key": "/home/YOU/.ssh/dgx_prod-dgx" }
  ],
  "refreshSeconds": 30,
  "overview": true,
  "overviewSeconds": 60,
  "actions": false
}
```

| Key | Meaning |
|---|---|
| `clusters` | Name, head node, SSH user, optional port, private key path |
| `refreshSeconds` | Cluster tab refresh, 10–600 (visible tab only) |
| `overview` / `overviewSeconds` | Show the All clusters tab and how often it refreshes, 30–3600 |
| `actions` | Allow drain/resume and cordon/uncordon |

Saving from Settings only changes these keys; anything else in the file is kept.

## Uninstall

```bash
rm -rf ~/.local/share/cockpit/dgx-overview
rm -rf ~/.config/cockpit-dgx-overview
```

If you installed system-wide:

```bash
sudo rm -rf /usr/share/cockpit/dgx-overview
```

Keys generated by Settings stay in `~/.ssh/dgx_*`; remove them and their
`authorized_keys` entries on the head nodes if you no longer need them.

## Development

Clone the repo and symlink it into your Cockpit directory so edits are
picked up on reload:

```bash
git clone https://github.com/samjage/cockpit-dgx-overview.git
cd cockpit-dgx-overview
ln -s "$(pwd)" ~/.local/share/cockpit/dgx-overview
```

Run the tests (Node.js and bash; no cluster needed):

```bash
tests/run.sh
```

They run the real head-node script against fake `cmsh`, `sinfo`, `squeue`
and `kubectl` that print real output formats, check every parser, and run the
action scripts with hostile node names and reasons.

`tools/dgx-probe.sh` is a read-only, redacting capture of a cluster's tool
output, useful for checking the parsers against a new BCM or Slurm version.

## Contributing

Issues and pull requests are welcome. When reporting a bug, please include:

- Your Cockpit version (`cockpit-bridge --version`)
- Your BCM and Slurm versions (`cmsh -c "main; versioninfo"`, `sinfo -V`)
- The browser console output (F12 → Console)
- Ideally a redacted capture from `tools/dgx-probe.sh`

## License

MIT — see [LICENSE](LICENSE).

## Author

Sam Jage — [github.com/samjage](https://github.com/samjage)
