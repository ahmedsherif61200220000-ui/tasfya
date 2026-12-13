#!/usr/bin/env bash
# Install a new release next to the current one, restart, check, and roll back automatically if it does not answer.
#   sudo tasfya-update /root/tasfya-0.5.0.tar.gz
# The server itself takes a verified backup before any database migration.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)."; exit 1; }
TAR="${1:?usage: tasfya-update <release.tar.gz>}"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
tar -xzf "$TAR" -C "$tmp"
SRC="$(find "$tmp" -maxdepth 2 -name package.json -printf '%h\n' | head -1)"
[[ -f "$SRC/server/index.js" ]] || { echo "Not a release archive."; exit 1; }
VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SRC/package.json")"
PREV="$(readlink -f /opt/tasfya/app)"
REL="/opt/tasfya/releases/$VERSION"
[[ "$REL" != "$PREV" ]] || { echo "Version $VERSION is already installed."; exit 1; }
echo "==> Backup before update"; tasfya-cli backup
rm -rf "$REL" && mkdir -p "$REL"
cp -a "$SRC/package.json" "$SRC/server" "$SRC/shared" "$SRC/public" "$SRC/deploy" "$REL/"
chown -R root:root "$REL" && chmod -R go-w "$REL"
ln -sfn "$REL" /opt/tasfya/app
systemctl restart tasfya
ok=0
for i in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/api/auth/me || true)"
  if [[ "$code" == 401 || "$code" == 200 ]] && curl -fsS -o /dev/null http://127.0.0.1:8080/manifest.webmanifest; then ok=1; break; fi
  sleep 2
done
if [[ $ok == 1 ]]; then
  echo "==> $VERSION is running (previous: $(basename "$PREV"))"
else
  echo "==> $VERSION did not start: rolling back to $(basename "$PREV")"
  journalctl -u tasfya -n 30 --no-pager || true
  ln -sfn "$PREV" /opt/tasfya/app && systemctl restart tasfya
  exit 1
fi
