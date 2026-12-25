#!/bin/sh
# OPS-3: reads the missing hours in batches and saves the raw hours after each one, before any derived build. A crash
# in the build or a job timeout loses at most the batch in progress. Exits with the last batch's archive status.
# DATA-INTEGRITY item 1: no check runs here. The checks are the workflow's own job (`audit`), after
# the candles are published. The clock below is the read's alone: from 22 to 25 Dec 2026 it held a 14-minute check too, so
# every run looked like a full batch, repeated the check three times, and published 2 minutes of reading 45 minutes late.
# A batch that ends before its budget has no more hours to read, so the run stops there.
set -u
BATCHES=3
MINUTES=10
batch=1
while :; do
  started=$(date +%s)
  node scripts/tape/archive.mjs --out tape-data --max-hours 48 --max-minutes "$MINUTES"
  status=$?
  elapsed=$(( $(date +%s) - started ))
  sh scripts/tape/save-data.sh || exit 4
  echo "batch $batch: archive status $status, read for $elapsed s"
  if [ "$batch" -ge "$BATCHES" ] || [ "$elapsed" -lt $(( (MINUTES - 1) * 60 )) ]; then
    exit "$status"
  fi
  batch=$(( batch + 1 ))
done
