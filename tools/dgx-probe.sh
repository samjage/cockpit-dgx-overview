#!/usr/bin/env bash
# dgx-probe.sh - one-time, read-only capture of a DGX cluster's tool output,
# redacted, so the Cockpit plugin can be built against real formats.
#
# Run on the cluster head node (BCM and/or Slurm) as your normal user:
#   bash dgx-probe.sh
# Optional environment:
#   NODE=<dgx node>     node to sample over SSH (default: first node Slurm/BCM lists)
#   UFM_URL=https://ufm.example   UFM_USER=admin   (password is prompted, hidden)
#   LINES=60            max lines kept per command
#
# Read-only: no changes are made anywhere. The only sudo use is `sudo -n -l`,
# which lists your sudo rights and never prompts.
# Output: ~/dgx-probe-<date>.txt, redacted. Review it before sharing.

set -u
LINES="${LINES:-60}"
STAMP="$(date +%Y%m%d-%H%M)"
OUT="$HOME/dgx-probe-$STAMP.txt"
WORK="$(mktemp -d)"
RAW="$WORK/raw.txt"
SECRETS="$WORK/secrets.txt"
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

have() { command -v "$1" >/dev/null 2>&1; }

section() { printf '\n######## %s ########\n' "$1" >> "$RAW"; }

# run "<label>" cmd args...  -> output (stdout+stderr), exit code, capped length
run() {
    local label="$1"; shift
    printf '\n=== %s\n$ %s\n' "$label" "$*" >> "$RAW"
    local out rc
    out="$(timeout 30 "$@" 2>&1)"; rc=$?
    printf '%s\n' "$out" | head -n "$LINES" >> "$RAW"
    local n; n="$(printf '%s\n' "$out" | wc -l)"
    [ "$n" -gt "$LINES" ] && printf '... (%s more lines cut)\n' "$((n - LINES))" >> "$RAW"
    printf '[exit %s]\n' "$rc" >> "$RAW"
}

# same, through a shell string (for pipes)
runsh() { local label="$1"; shift; run "$label" bash -c "$1"; }

# ---------------------------------------------------------------- environment
section "ENVIRONMENT"
runsh "os" 'grep -E "^(NAME|VERSION)=" /etc/os-release; uname -r'
for t in sinfo squeue scontrol sacct cmsh kubectl nvidia-smi dcgmi pdsh ssh python3 jq curl ibstat; do
    printf '%-11s %s\n' "$t" "$(command -v "$t" || echo 'not installed')" >> "$RAW"
done
have sinfo && run "slurm version" sinfo -V
have cmsh  && run "bcm version" cmsh -c "main; versioninfo"

# ---------------------------------------------------------------- slurm
if have sinfo; then
    section "SLURM"
    run "summary" sinfo -s
    run "nodes (parseable)" sinfo -N -h -o "%N|%T|%P|%G|%C|%m|%e|%E"
    run "gres types" sinfo -h -o "%G"
    runsh "sinfo json (first 6000 chars)" 'sinfo --json 2>&1 | head -c 6000'
    run "partitions" scontrol show partition
    run "nodes one-line" scontrol show nodes -o
    runsh "node json fields" 'scontrol show nodes --json 2>&1 | python3 -c "import json,sys; d=json.load(sys.stdin); n=d[\"nodes\"][0]; print(sorted(n.keys())); print({k:n[k] for k in (\"name\",\"state\",\"reason\",\"gres\",\"gres_used\",\"alloc_cpus\",\"cpus\",\"real_memory\",\"alloc_memory\") if k in n})"'
    run "jobs (parseable)" squeue -h -o "%i|%P|%j|%u|%T|%M|%D|%C|%b|%R"
    runsh "squeue json (first 6000 chars)" 'squeue --json 2>&1 | head -c 6000'
    runsh "config" 'scontrol show config | grep -E "^(ClusterName|SlurmctldHost|SlurmUser|SelectType|SelectTypeParameters|GresTypes|AccountingStorageType|SLURM_VERSION) "'
fi

# ---------------------------------------------------------------- pick a sample node
if [ -z "${NODE:-}" ]; then
    if have sinfo; then NODE="$(sinfo -N -h -o '%N' | head -n 1)"; fi
    if [ -z "${NODE:-}" ] && have cmsh; then
        NODE="$(cmsh -c 'device; list -t physicalnode' 2>/dev/null | awk 'NR>2 && $2!="" {print $2; exit}')"
    fi
fi
printf '\nSample node: %s\n' "${NODE:-none found}" >> "$RAW"

if have scontrol && [ -n "${NODE:-}" ]; then
    run "slurm node detail" scontrol show node "$NODE"
fi

# ---------------------------------------------------------------- sudo rights (never prompts)
section "SUDO"
run "sudo -n -l" sudo -n -l

# ---------------------------------------------------------------- bcm
if have cmsh; then
    section "BASE COMMAND MANAGER"
    run "devices" cmsh -c "device; list"
    run "device status" cmsh -c "device; status"
    run "categories" cmsh -c "category; list"
    run "partitions" cmsh -c "partition; list"
    if [ -n "${NODE:-}" ]; then
        run "health (sample node)" cmsh -c "device; use $NODE; latesthealthdata"
        runsh "metric names (sample node)" "cmsh -c 'device; use $NODE; latestmetricdata' | awk '{print \$1}' | sort -u | tr '\n' ' '"
        runsh "gpu metrics (sample node)" "cmsh -c 'device; use $NODE; latestmetricdata' | grep -i -E '^(gpu|nvlink|xid|ecc)|gpu[0-9]' "
    fi
    run "list, delimited" cmsh -c "device; list -d '|'"
    run "list, chosen fields" cmsh -c "device; list -f hostname:0,category:0,status:0,ip:0 -d '|'"
    run "status, delimited" cmsh -c "device; status -d '|'"
    runsh "failing checks, all devices" "for d in \$(cmsh -c 'device; list' | awk 'NR>0 {print \$2}'); do echo \"## \$d\"; cmsh -c \"device; use \$d; latesthealthdata\" | grep -v -E ' PASS '; done"
    run "health check definitions" cmsh -c "monitoring setup; list"
fi

# ---------------------------------------------------------------- gpu node over ssh
if [ -n "${NODE:-}" ] && have ssh; then
    section "GPU NODE (ssh $NODE)"
    S=(ssh -o BatchMode=yes -o ConnectTimeout=5 "$NODE")
    if ! "${S[@]}" true >/dev/null 2>&1; then
        run "ssh test (fails: remaining node checks skipped)" "${S[@]}" true
    else
    run "nvidia-smi list" "${S[@]}" nvidia-smi -L
    run "nvidia-smi query" "${S[@]}" nvidia-smi --query-gpu=index,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit,ecc.errors.uncorrected.volatile.total,ecc.errors.corrected.volatile.total,clocks_throttle_reasons.active,pstate --format=csv
    run "nvlink status" "${S[@]}" nvidia-smi nvlink -s
    run "dcgm discovery" "${S[@]}" dcgmi discovery -l
    run "dcgm health" "${S[@]}" dcgmi health -c
    run "dcgm exporter" "${S[@]}" bash -c "curl -s --max-time 5 http://localhost:9400/metrics | grep -E '^DCGM_FI_DEV_(GPU_UTIL|FB_USED|FB_FREE|GPU_TEMP|POWER_USAGE|XID_ERRORS|ECC_DBE_VOL_TOTAL|NVLINK_BANDWIDTH_TOTAL)' | head -n 24"
    run "xid (kernel log, 7 days)" "${S[@]}" bash -c "journalctl -k --since -7d --no-pager 2>&1 | grep -i 'NVRM: Xid' | tail -n 10; echo done"
    run "ib ports" "${S[@]}" bash -c "ibstat 2>&1 | grep -E 'CA |State|Physical state|Rate|Link layer' | head -n 60"
    fi
fi

# ---------------------------------------------------------------- kubernetes
if have kubectl; then
    section "KUBERNETES"
    run "nodes" kubectl get nodes -o wide
    runsh "node conditions" "kubectl get nodes -o json | python3 -c \"import json,sys; d=json.load(sys.stdin); [print(n['metadata']['name'], {c['type']:c['status'] for c in n['status']['conditions']}, n['status'].get('capacity',{}).get('nvidia.com/gpu'), n['metadata'].get('labels',{}).get('nvidia.com/gpu.product')) for n in d['items']]\""
    runsh "gpu pods" "kubectl get pods -A -o wide 2>&1 | grep -i -E 'gpu|dcgm|nvidia|NAMESPACE'"
    runsh "gpu capacity" "kubectl get nodes -o custom-columns=NAME:.metadata.name,GPU:.status.capacity.nvidia\\.com/gpu,ALLOC:.status.allocatable.nvidia\\.com/gpu"
fi

# ---------------------------------------------------------------- ufm rest api
if [ -n "${UFM_URL:-}" ]; then
    section "UFM ($UFM_URL)"
    UFM_URL="${UFM_URL%/}"   # no trailing slash, or paths become //ufmRest
    UFM_USER="${UFM_USER:-admin}"
    read -r -s -p "UFM password for $UFM_USER: " UFM_PASS; echo
    printf '%s\n' "$UFM_PASS" > "$SECRETS"
    # curl reads credentials from a config on stdin, so they never appear in ps
    ufm() {
        printf 'user = "%s:%s"\n' "$UFM_USER" "$UFM_PASS" |
            curl -sk --max-time 20 -K - "$UFM_URL$1" -w '\n[http %{http_code}]'
    }
    trim() {   # show item count and the first 2 items of a JSON list
        python3 -c '
import json,sys
raw=sys.stdin.read().rstrip("\n"); body,_,code=raw.rpartition("\n")
try:
    d=json.loads(body)
except Exception:
    import re
    t=re.search(r"<title>(.*?)</title>",body,re.S|re.I)
    print(("HTML page, title: "+t.group(1).strip()) if t else body[:1500]); print(code); sys.exit()
# names that identify devices or sites: hide the value, keep the key
HIDE={"system_name","node_description","hostname","host","name","ip","server_ip",
      "mgmt_ip","ip_address","system_ip","guid","system_guid","peer_node_name","object_name",
      "location","serial_number","user","username"}
def scrub(x):
    if isinstance(x,dict):
        return {k:("[hidden]" if k.lower() in HIDE and isinstance(v,str) and v else scrub(v)) for k,v in x.items()}
    if isinstance(x,list):
        return [scrub(i) for i in x]
    return x
d=scrub(d)
if isinstance(d,list):
    print("count:",len(d)); print(json.dumps(d[:2],indent=1)[:4000])
elif isinstance(d,dict):
    print(json.dumps(d,indent=1)[:4000])
print(code)'
    }
    # which API base does this UFM answer on? (version endpoint on each known base)
    for base in /ufmRest /ufmRestV2 /ufmRestV3; do
        printf '\n=== UFM base check %s\n' "$base" >> "$RAW"
        ufm "$base/app/ufm_version" 2>&1 | trim >> "$RAW" 2>&1
    done
    printf '\n=== UFM web root\n' >> "$RAW"
    ufm "/" 2>&1 | trim >> "$RAW" 2>&1
    for path in /ufmRest/app/alarms \
                "/ufmRest/resources/systems?type=switch" /ufmRest/resources/links \
                "/ufmRest/resources/ports?active=true" "/ufmRest/app/events?rest_api_type=active_alarms"; do
        printf '\n=== UFM GET %s\n' "$path" >> "$RAW"
        ufm "$path" 2>&1 | trim >> "$RAW" 2>&1
    done
    unset UFM_PASS
fi

# ---------------------------------------------------------------- redaction
# Hostnames, IPs, MACs, GPU UUIDs, GUIDs, serials, users and job names become
# consistent placeholders. The mapping is never written anywhere.
{
    hostname -s; hostname -f; hostname -d
    have sinfo && sinfo -h -N -o '%N'
    have sinfo && sinfo -h -o '%n'
    have cmsh && cmsh -c 'device; list' 2>/dev/null | awk 'NR>2 {print $2}'
    have kubectl && kubectl get nodes -o name 2>/dev/null | sed 's#node/##'
    [ -n "${NODE:-}" ] && echo "$NODE"
    [ -n "${UFM_URL:-}" ] && echo "$UFM_URL" | sed -E 's#^https?://##; s#[:/].*##'
} 2>/dev/null | sort -u > "$WORK/hosts.txt"
{
    id -un
    have squeue && squeue -h -o '%u'
    [ -n "${UFM_USER:-}" ] && echo "$UFM_USER"
} 2>/dev/null | sort -u > "$WORK/users.txt"
{ have squeue && squeue -h -o '%j'; } 2>/dev/null | sort -u > "$WORK/jobs.txt"

python3 - "$RAW" "$WORK/hosts.txt" "$WORK/users.txt" "$WORK/jobs.txt" "$SECRETS" > "$OUT" <<'PY'
import re, sys
raw, hostf, userf, jobf, secf = sys.argv[1:6]
text = open(raw, errors="replace").read()

def words(path):
    try:
        return [w.strip() for w in open(path) if w.strip()]
    except OSError:
        return []

# never let a secret through, whatever else happens
for s in words(secf):
    text = text.replace(s, "[REDACTED-SECRET]")

maps = {}
def token(kind, value):
    m = maps.setdefault(kind, {})
    if value not in m:
        m[value] = "%s-%02d" % (kind, len(m) + 1)
    return m[value]

def replace_words(items, kind, min_len=2):
    global text
    skip = {"admin", "root", "slurm", "localhost", "none", "(null)", "n/a"}
    for w in sorted(set(items), key=len, reverse=True):
        if len(w) < min_len or w.lower() in skip:
            continue
        text = re.sub(r"(?<![\w.-])" + re.escape(w) + r"(?![\w-])", lambda _: token(kind, w), text)

hosts = words(hostf)
domains = [h.split(".", 1)[1] for h in hosts if "." in h and "." in h.split(".", 1)[1]]
replace_words([h for h in hosts if "." in h], "host")          # FQDNs first
replace_words(domains, "domain", 4)
replace_words([h for h in hosts if "." not in h], "host")
replace_words(words(userf), "user")
replace_words(words(jobf), "job", 3)

subs = [
    (r"GPU-[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}", "gpuuuid"),
    (r"MIG-[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}", "miguuid"),
    (r"\b(?:[0-9a-fA-F]{2}:){5,19}[0-9a-fA-F]{2}\b", "mac"),
    (r"\b0x[0-9a-fA-F]{12,16}\b", "guid"),
    (r"\b[0-9a-fA-F]{16}\b", "guid"),
    (r"\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b", "ip"),
]
for pat, kind in subs:
    text = re.sub(pat, lambda m, k=kind: token(k, m.group(0)), text)

# serial numbers: keep the key, hide the value
text = re.sub(r'(?im)(serial[\w ]*["\']?\s*[:=]\s*["\']?)([^\s,"\']+)', lambda m: m.group(1) + token("serial", m.group(2)), text)

head = "# dgx-probe output (redacted). Review before sharing.\n# placeholders: " + \
       ", ".join("%s x%d" % (k, len(v)) for k, v in sorted(maps.items())) + "\n"
sys.stdout.write(head + text)
PY
chmod 600 "$OUT"
echo "Wrote $OUT ($(wc -l < "$OUT") lines). Review it, then send it over."
