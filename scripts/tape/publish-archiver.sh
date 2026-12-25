#!/bin/sh
# Copies the archiver from this repo (the source of truth, where the tests run) into a
# checkout of the public repo AnastasisP/aero-tape-data (main branch), then shows the diff.
#   scripts/tape/publish-archiver.sh <path to aero-tape-data checkout>
# Commit and push there by hand after reviewing the diff.
set -eu
dest="${1:?usage: publish-archiver.sh <aero-tape-data checkout>}"
src="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$dest/scripts/tape" "$dest/lib/data/aero-v3/registry" "$dest/lib/data/aero-v3/tape" "$dest/lib/format"
cp "$src"/scripts/tape/*.mjs "$src"/scripts/tape/*.sh "$dest/scripts/tape/"
cp "$src/lib/data/aero-v3/registry/chains.json" "$src/lib/data/aero-v3/registry/deployments.json" "$dest/lib/data/aero-v3/registry/"
cp "$src"/lib/data/aero-v3/tape/*.mjs "$dest/lib/data/aero-v3/tape/"
# allocations.mjs imports it (2026-12-20: a missing file here would stop every hourly run)
cp "$src/lib/format/half-up.mjs" "$dest/lib/format/"
cp "$src/specs/goal/PREREG-tape-measurement.md" "$dest/PREREG.md"
# The query code is NOT copied here: this checkout is public. publish-query.sh sends it to the private repo.
rm -f "$dest/scripts/tape/api-files.mjs" "$dest/scripts/tape/publish-query.sh"
git -C "$dest" status --short
