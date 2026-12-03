# Changelog

## 0.1.0 - 2026-12-03

First version: one DGX cluster, read-only.

- One SSH connection per refresh to the head node with that cluster's own key;
  a fixed script is sent over stdin and returns tagged sections.
- Panels: health hero, summary cards, BCM nodes with failing health checks,
  per-GPU metrics from BCM (utilization, memory, temperature, power, ECC, XID),
  Slurm nodes and jobs, Kubernetes nodes and pods that are not running.
  Panels hide when their tool is not on the head node.
- Fails closed on unknown cluster, invalid config values or unreadable key;
  refuses changed SSH host keys (own known_hosts file).
- GPU data from nodes that are not UP is shown as stale and never alarms.
- Refresh clock; refresh pauses when the tab is hidden.
- `tools/dgx-probe.sh`: read-only, redacting capture of cluster tool output.
- `tests/run.sh`: runs the real remote script against fake tools and checks parsers.
