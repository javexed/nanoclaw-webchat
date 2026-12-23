#!/usr/bin/env bash
# The systemd slice every agent workload container runs under: the ceiling on
# memory, CPU and tasks for ALL workloads of one NanoClaw install, whatever
# the agents' own quotas add up to. Once per host, as root.
#
#   sudo deploy/workloads-slice.sh --name nanoclaw-wl-<install>.slice --memory 40% [--cpus 4] [--tasks 8192]
#
# --memory is a size (8G, 12288M) or a share of the host's physical memory
# (40%, recommended): MemoryMax. MemoryHigh (where the kernel starts
# reclaiming) is set a tenth below it. NanoClaw admits stacks against
# MemoryMax as systemd resolves it, in bytes (`systemctl show -p MemoryMax`).
#
# A percentage follows the host's size: systemd resolves it when it reads the
# unit, i.e. at boot and at `systemctl daemon-reload` (which also applies the
# new value to the running slice; checked on systemd 255). An Azure VM resize
# restarts the VM, so the slice follows on its own; after any other change of
# memory, run `sudo systemctl daemon-reload`. NanoClaw reads the value at every
# start of a stack, so no NanoClaw restart is needed.
#
# --print writes the unit to stdout and changes nothing (no root needed).
#
# NanoClaw names the slice it expects in its preflight error (and in
# NANOCLAW_WORKLOAD_SLICE when set). Re-running changes the limits in place.
set -euo pipefail

NAME=''
MEMORY=''
CPUS=''
TASKS=8192
PRINT=''
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --memory) MEMORY="$2"; shift 2 ;;
    --cpus) CPUS="$2"; shift 2 ;;
    --tasks) TASKS="$2"; shift 2 ;;
    --print) PRINT=1; shift ;;
    *) echo "usage: $0 --name <slice> --memory <size or share, e.g. 40% or 8G> [--cpus N] [--tasks N] [--print]" >&2; exit 2 ;;
  esac
done

[ -n "$PRINT" ] || [ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[[ "$NAME" =~ ^nanoclaw-wl-[A-Za-z0-9_-]+\.slice$ ]] || { echo "--name must be nanoclaw-wl-<install>.slice" >&2; exit 2; }
# Numbers are read as decimal (10#): a leading zero (08%) is not octal.
# MemoryHigh: a tenth below MemoryMax, in the same form (a share, or whole MiB).
if [[ "$MEMORY" =~ ^([0-9]{1,2})%$ ]] && (( 10#${BASH_REMATCH[1]} >= 5 )); then
  PCT=$(( 10#${BASH_REMATCH[1]} ))
  MEMORY="${PCT}%"
  HIGH="$(( PCT * 9 / 10 ))%"
elif [[ "$MEMORY" =~ ^([0-9]{1,15})([KMGT]?)$ ]]; then
  NUM=$(( 10#${BASH_REMATCH[1]} ))
  UNIT="${BASH_REMATCH[2]}"
  case "$UNIT" in
    '') MIB=$(( NUM / 1048576 )) ;;
    K) MIB=$(( NUM / 1024 )) ;;
    M) MIB=$NUM ;;
    G) MIB=$(( NUM * 1024 )) ;;
    T) MIB=$(( NUM * 1024 * 1024 )) ;;
  esac
  (( MIB >= 256 )) || { echo "--memory must be at least 256M" >&2; exit 2; }
  MEMORY="${NUM}${UNIT}"
  HIGH="$(( MIB * 9 / 10 ))M"
else
  echo "--memory must be a size like 8G or a share from 5% to 99% like 40%" >&2; exit 2
fi
[[ "$TASKS" =~ ^[0-9]{1,9}$ ]] || { echo "--tasks must be a number" >&2; exit 2; }
TASKS=$(( 10#$TASKS ))
if [ -n "$CPUS" ]; then
  [[ "$CPUS" =~ ^[0-9]{1,6}$ ]] || { echo "--cpus must be a whole number" >&2; exit 2; }
  CPUS=$(( 10#$CPUS ))
fi
# Every value the unit gets, checked once more: nothing half-computed is ever written.
[[ "$MEMORY" =~ ^[0-9]+[%KMGT]?$ && "$HIGH" =~ ^[0-9]+[%M]$ ]] || { echo "could not work out the limits" >&2; exit 1; }

unit() {
  echo '[Unit]'
  echo 'Description=NanoClaw agent workloads'
  echo 'Before=slices.target'
  echo
  echo '[Slice]'
  echo 'MemoryAccounting=yes'
  echo "MemoryHigh=$HIGH"
  echo "MemoryMax=$MEMORY"
  echo "MemorySwapMax=0"
  echo "TasksMax=$TASKS"
  if [ -n "$CPUS" ]; then echo "CPUQuota=$((CPUS * 100))%"; fi
}
# The whole unit first: a failure stops here, before anything is written.
TEXT="$(unit)"
if [ -n "$PRINT" ]; then printf '%s\n' "$TEXT"; exit 0; fi

FILE="/etc/systemd/system/$NAME"
# A temp file renamed into place: the unit is never there half-written.
TMP="$(mktemp "/etc/systemd/system/.$NAME.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
printf '%s\n' "$TEXT" >"$TMP"
chmod 0644 "$TMP"
mv -f "$TMP" "$FILE"
trap - EXIT
systemctl daemon-reload
systemctl start "$NAME"
systemctl show "$NAME" -p LoadState -p MemoryMax -p MemoryHigh -p TasksMax -p CPUQuotaPerSecUSec
