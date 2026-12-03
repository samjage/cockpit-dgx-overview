# cockpit-dgx-overview

A [Cockpit](https://cockpit-project.org/) plugin that shows the health of an
NVIDIA DGX cluster managed by Base Command Manager: nodes and failing health
checks, per-GPU metrics, Slurm nodes and jobs, and Kubernetes nodes and pods.
Panels for anything the cluster doesn't run (Slurm, Kubernetes) stay hidden.

Status: 0.3.0. One tab per cluster, an **All clusters** overview, a Settings
tab, and optional node actions (Slurm drain/resume, Kubernetes
cordon/uncordon), which are off until you enable them in Settings.

## How it works

Cockpit runs on any Linux host (for example an Ubuntu VM). For each refresh
the plugin makes **one SSH connection** to the cluster's head node with that
cluster's own key, and sends a fixed, read-only script over stdin. The script
runs `cmsh`, `sinfo`/`squeue` and `kubectl` on the head node and returns
tagged sections that the page parses. Nothing typed in the browser becomes part
of the remote command.

- Unknown cluster, invalid config values or an unreadable key: the page shows
  an error and runs nothing.
- Host keys are stored in `~/.config/cockpit-dgx-overview/known_hosts`. A new
  head node is trusted on first connect; a changed key is always refused.
- GPU numbers from a node that is not UP are shown greyed out and never raise
  alarms, because BCM's last sample may be days old.

## Install (Ubuntu)

```bash
sudo apt install cockpit            # if not already installed
curl -fsSL https://raw.githubusercontent.com/samjage/cockpit-dgx-overview/main/install.sh | bash
```

Log out of Cockpit and back in, open **DGX Cluster**, and go to the
**⚙ Settings** tab:

1. Enter a name, the head node's address, user and port.
2. Pick an existing key from `~/.ssh`, or let Settings generate one
   (`~/.ssh/dgx_<name>`). It then shows the exact `ssh-copy-id` command to
   install the public key on the head node.
3. **Test and add**: the cluster is only added once an SSH test succeeds. The
   test also shows which of BCM, Slurm and Kubernetes the head node has.

Each cluster gets its own tab with a status dot (a light `hostname` over SSH
every minute). Hidden tabs are paused. Settings can also rename, reorder,
remove (the key file is kept), test, and **forget a head node's host key**
after it has been reinstalled.

Settings are stored in `~/.config/cockpit-dgx-overview/config.json`:

```json
{
  "clusters": [
    { "name": "my-dgx", "host": "192.0.2.10", "user": "root", "key": "/home/YOU/.ssh/dgx_my-dgx" }
  ],
  "refreshSeconds": 30
}
```

## All clusters overview

The first tab shows one read-only card per cluster: health and its reasons,
BCM nodes up/down, GPUs (healthy, XID, ECC errors, no live data), Slurm and
Kubernetes node states, jobs, failing checks and pods not running. Rows or
grid layout, Export CSV, Print / PDF. It refreshes every 60 seconds (set in
Settings) and only while it is the visible tab. Click a card to open that
cluster's tab.

## Node actions

Enable in Settings ("Allow node actions"). Then the cluster tabs show:

- **Slurm**: Drain (asks for a reason) or Resume, per node
- **Kubernetes**: Cordon or Uncordon, per node

Every action asks for confirmation naming the cluster, its head node and the
node, and only targets a node the cluster just reported. The node name and
reason are sent base64-encoded inside a fixed script, so no typed text can run
as a command on the head node. With a non-root SSH user, Slurm actions need
passwordless sudo for `scontrol`.

## Requirements

- Cockpit 286 or later on the host running the plugin, plus `ssh`.
- On the head node: `bash`, `python3`, and whichever of `cmsh` (BCM),
  `sinfo`/`squeue` (Slurm) and `kubectl` the cluster uses. Tested against the
  output formats of BCM 11.0, Slurm 25.05 and Kubernetes 1.35.

## Tools

`tools/dgx-probe.sh` is a read-only, redacting capture of a cluster's tool
output, used to build and check the parsers against real formats.

## License

See [LICENSE](LICENSE).
