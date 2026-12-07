#!/bin/sh
# DATA-INTEGRITY items 1 and 2: the audit of the archive, run AFTER the run's push. It reads, alerts and exits
# non-zero; it never saves or deletes, and nothing waits on it: the next append starts from the watermark.
#   sh scripts/tape/audit.sh [tape-data dir]
set -u
dir="${1:-tape-data}"
base=HEAD
git -C "$dir" rev-parse --verify -q HEAD~1 > /dev/null 2>&1 && base=HEAD~1
bad=0
node scripts/tape/verify-archive.mjs --dir "$dir" --offline --base "$base" || bad=1
node scripts/tape/verify-exact.mjs --dir "$dir" --sample 50 || bad=1
if [ "$bad" -ne 0 ]; then
  echo "::error title=tape audit failed::the data was saved and pushed; an older file or a continuity check is wrong (see the log above)"
  exit 1
fi
