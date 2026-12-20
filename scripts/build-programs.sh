#!/usr/bin/env bash
# Turbo: build every on-chain program in parallel.
#
# The four programs (v2 launchpad+pool, v3 launchpad+pool) are
# independent rattlec invocations, so they fan out across cores instead
# of building one after another. Output .so bytes are identical to a
# serial build (verified by SHA-256; see TURBO.md).
#
# Usage: RATTLEC=/path/to/rattlec scripts/build-programs.sh [out-dir]
set -euo pipefail
cd "$(dirname "$0")/.."
RATTLEC="${RATTLEC:-rattlec}"
OUT="${1:-target/programs}"
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 4)}"
mkdir -p "$OUT"
printf '%s\n' programs/launchpad.rt programs/pool.rt \
              programs/v3/launchpad.rt programs/v3/pool.rt |
while read -r f; do
    printf '%s\t%s/%s.so\n' "$f" "$OUT" "$(echo "$f" | tr / _ | sed 's/\.rt$//')"
done |
xargs -P "$JOBS" -L1 sh -c '"$0" build "$1" -o "$2"' "$RATTLEC"
echo "built 4 programs into $OUT"
