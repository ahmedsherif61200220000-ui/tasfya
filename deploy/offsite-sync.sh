#!/usr/bin/env bash
# Copy new backup files to B2. "--immutable": a file that already exists there is never replaced.
# Result is written to offsite-state.json, which the app shows (warning on the home screen if stale).
set -uo pipefail
DIR="${TASFYA_BACKUP_DIR:-/var/lib/tasfya/backups}"
STATE="$DIR/offsite-state.json"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
fail() { printf '{"ok":false,"at":"%s","error":"%s"}\n' "$(now)" "$1" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"; echo "OFFSITE FAILED: $1" >&2; exit 1; }
[[ -n "${RCLONE_CONFIG_OFFSITE_ACCOUNT:-}" && -n "${RCLONE_CONFIG_OFFSITE_KEY:-}" && -n "${OFFSITE_BUCKET:-}" ]] || fail "not configured"
export RCLONE_CONFIG=/dev/null
rclone copy "$DIR" "offsite:$OFFSITE_BUCKET/backups" --include '*.tsfy' --immutable --checksum --transfers 2 --retries 5 --low-level-retries 10 -q || fail "upload error"
local_n=$(find "$DIR" -maxdepth 1 -name '*.tsfy' | wc -l)
# every local backup must now be present remotely with the same size (any difference or error = failure)
rclone check "$DIR" "offsite:$OFFSITE_BUCKET/backups" --include '*.tsfy' --one-way --size-only -q || fail "remote copy incomplete"
printf '{"ok":true,"at":"%s","files":%s}\n' "$(now)" "$local_n" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
