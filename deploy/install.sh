#!/usr/bin/env bash
# First installation on a fresh Ubuntu 24.04 LTS server, run as root from the unpacked release folder:
#   sudo bash deploy/install.sh tasfya.example.com
# Safe to run again: it never overwrites the data, the master key or an existing configuration.
# Packages come only from Ubuntu's signed archive; Node.js is the official build, checked against a pinned SHA-256.
set -euo pipefail

DOMAIN="${1:-}"
[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)."; exit 1; }
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { echo "usage: install.sh <domain>   e.g. tasfya.example.com"; exit 1; }
. /etc/os-release
[[ "${ID:-}" == ubuntu && "${VERSION_ID:-}" == 24.04 ]] || { echo "This script is written for Ubuntu 24.04 LTS."; exit 1; }

SRC="$(cd "$(dirname "$0")/.." && pwd)"
[[ -f "$SRC/server/index.js" && -f "$SRC/package.json" ]] || { echo "Run it from the unpacked release folder."; exit 1; }
VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SRC/package.json")"

NODE_VER=26.15.0 # security release of 2026-12-07; hashes copied from nodejs.org/dist/v26.15.0/SHASUMS256.txt
case "$(uname -m)" in
  x86_64)  NODE_ARCH=x64;   NODE_SHA=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6 ;;
  aarch64) NODE_ARCH=arm64; NODE_SHA=9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af ;;
  *) echo "Unsupported CPU $(uname -m)"; exit 1 ;;
esac

step() { printf '\n==> %s\n' "$*"; }

step "System updates and packages (Ubuntu archive only)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get -y -q upgrade
apt-get -y -q install caddy rclone ufw unattended-upgrades curl xz-utils ca-certificates sqlite3

step "Automatic security updates (reboot at 04:30 Cairo if needed)"
cat > /etc/apt/apt.conf.d/52tasfya-upgrades <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
EOF
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
timedatectl set-timezone Africa/Cairo || true

step "Node.js $NODE_VER (official build, checksum verified)"
if [[ "$(/opt/node/bin/node --version 2>/dev/null || true)" != "v$NODE_VER" ]]; then
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  curl -fsSLo "$tmp/node.tar.xz" "https://nodejs.org/dist/v$NODE_VER/node-v$NODE_VER-linux-$NODE_ARCH.tar.xz"
  echo "$NODE_SHA  $tmp/node.tar.xz" | sha256sum -c -
  rm -rf /opt/node.new && mkdir -p /opt/node.new
  tar -xJf "$tmp/node.tar.xz" -C /opt/node.new --strip-components=1
  rm -rf /opt/node && mv /opt/node.new /opt/node
fi
/opt/node/bin/node --version

step "Service account and folders"
id tasfya >/dev/null 2>&1 || useradd --system --home-dir /var/lib/tasfya --shell /usr/sbin/nologin tasfya
install -d -o root -g root -m 0755 /opt/tasfya /opt/tasfya/releases
install -d -o tasfya -g tasfya -m 0700 /var/lib/tasfya /var/lib/tasfya/data /var/lib/tasfya/backups
install -d -o root -g tasfya -m 0750 /etc/tasfya

step "Application $VERSION (read-only for the service)"
REL="/opt/tasfya/releases/$VERSION"
rm -rf "$REL.new" && mkdir -p "$REL.new"
cp -a "$SRC/package.json" "$SRC/server" "$SRC/shared" "$SRC/public" "$SRC/deploy" "$REL.new/"
chown -R root:root "$REL.new" && chmod -R go-w "$REL.new"
rm -rf "$REL" && mv "$REL.new" "$REL"
ln -sfn "$REL" /opt/tasfya/app

step "Configuration (kept if it already exists)"
[[ -f /etc/tasfya/tasfya.env ]] || install -o root -g tasfya -m 0640 "$SRC/deploy/tasfya.env.example" /etc/tasfya/tasfya.env
[[ -f /etc/tasfya/offsite.env ]] || install -o root -g tasfya -m 0640 "$SRC/deploy/offsite.env.example" /etc/tasfya/offsite.env
install -o root -g root -m 0755 "$SRC/deploy/tasfya-cli" /usr/local/bin/tasfya-cli
install -o root -g root -m 0755 "$SRC/deploy/offsite-sync.sh" /usr/local/bin/tasfya-offsite-sync
install -o root -g root -m 0755 "$SRC/deploy/update.sh" /usr/local/bin/tasfya-update
install -o root -g root -m 0644 "$SRC/deploy/tasfya.service" "$SRC/deploy/tasfya-offsite.service" "$SRC/deploy/tasfya-offsite.timer" /etc/systemd/system/

step "HTTPS with Caddy for $DOMAIN"
sed "s/__DOMAIN__/$DOMAIN/g" "$SRC/deploy/Caddyfile" > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl enable caddy >/dev/null
systemctl reload-or-restart caddy

step "Firewall: only SSH, HTTP (redirect + certificate) and HTTPS"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable

step "SSH: keys only"
if [[ -s /root/.ssh/authorized_keys ]] || compgen -G "/home/*/.ssh/authorized_keys" >/dev/null; then
  cat > /etc/ssh/sshd_config.d/50-tasfya.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
  systemctl reload ssh || systemctl reload sshd || true
else
  echo "WARNING: no SSH key found; password login left ON so you are not locked out. Add a key, then run this script again."
fi

systemctl daemon-reload
systemctl enable --now tasfya-offsite.timer >/dev/null # until configured it reports "not configured" and the app shows a warning

if [[ ! -f /var/lib/tasfya/data/master.key ]]; then
  cat <<EOF

==> Installed. Two steps remain, both done by YOU on this server:

  1) tasfya-cli init
     Prints the RECOVERY CODE: write it on paper, two copies, two places. Never on the phones, never in a photo.
  2) systemctl enable --now tasfya
     then for each admin:  tasfya-cli add-user <username> <name>
     and add the printed key to an authenticator app on that admin's phone.

  Off-site backups: put the Backblaze keys in /etc/tasfya/offsite.env (see docs/DEPLOY_AR.md), then
     systemctl start tasfya-offsite.service && systemctl status tasfya-offsite.service

  Open: https://$DOMAIN
EOF
else
  systemctl enable tasfya >/dev/null
  systemctl restart tasfya
  echo; echo "==> Updated and restarted. Open https://$DOMAIN"
fi
