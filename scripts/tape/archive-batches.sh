#!/bin/sh
# OPS-3: archives in batches and saves the raw hours after each one, before any derived build. A crash in the
# build or a job timeout loses at most the batch in progress. Exits with the last batch's archive status.
# DATA-INTEGRITY item 1: the audit (audit.sh) runs after the save and never stops the run: a failed audit leaves
# the hour saved, is announced (::error) and sets the exit code to 2 once the batches end. A batch that ends
# before its budget has no more hours to read, so the run stops there.
set -u
BATCHES=3
MINUTES=10
batch=1
audit=0
while :; do
  started=$(date +%s)
  node scripts/tape/archive.mjs --out tape-data --max-hours 48 --max-minutes "$MINUTES"
  status=$?
  sh scripts/tape/save-data.sh || exit 4
  sh scripts/tape/audit.sh tape-data || audit=2
  elapsed=$(( $(date +%s) - started ))
  echo "batch $batch: archive status $status, audit $audit, $elapsed s"
  if [ "$batch" -ge "$BATCHES" ] || [ "$elapsed" -lt $(( (MINUTES - 1) * 60 )) ]; then
    [ "$status" -ne 0 ] && exit "$status"
    exit "$audit"
  fi
  batch=$(( batch + 1 ))
done
