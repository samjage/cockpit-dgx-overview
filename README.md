# cockpit-dgx-overview

A [Cockpit](https://cockpit-project.org/) plugin that shows the health of an
NVIDIA DGX cluster managed by Base Command Manager: nodes and failing health
checks, per-GPU metrics, Slurm nodes and jobs, and Kubernetes nodes and pods.
Panels for anything the cluster doesn't run (Slurm, Kubernetes) stay hidden.

Status: early (0.1.0). Single cluster, read-only. Tabs for several clusters,
settings, an overview and drain/resume actions are planned.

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

Then give the Cockpit host a key for the head node:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/dgx_my-dgx -N ""
ssh-copy-id -i ~/.ssh/dgx_my-dgx.pub root@HEAD-NODE-IP
```

Edit `~/.config/cockpit-dgx-overview/config.json`:

```json
{
  "clusters": [
    { "name": "my-dgx", "host": "192.0.2.10", "user": "root", "key": "/home/YOU/.ssh/dgx_my-dgx" }
  ],
  "refreshSeconds": 30
}
```

Log out of Cockpit and back in; **DGX Cluster** appears in the menu. With more
than one cluster configured, open the page with `?cluster=<name>`.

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
