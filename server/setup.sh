#!/usr/bin/env bash
# Turns a fresh Ubuntu 24.04 server into an AI ITKP agent host: nginx serves the web app on the
# server's IP (plain HTTP), the ai-host service installs and runs agents, and the web app sets the
# domain, which gets an HTTPS certificate. Safe to run again: it updates ai-host and the web app.
#
#   curl -fsSL https://raw.githubusercontent.com/IT-Kamianets/ai-host/master/server/setup.sh | sudo bash
#
# Options (after "sudo bash -s --"):
#   --app <owner/repo>   the web app: the gh-pages branch of this GitHub repository
#                        (default WebArtWork/code.webart.work, the wawCode app)
#   --no-firewall        leave ufw alone (a cloud firewall or your own rules)
#   --no-swap            do not add a swap file on a server with less than 2 GB of memory
# AI_HOST_PACKAGE=<npm spec or .tgz> installs another ai-host build (for testing).
set -euo pipefail

APP="WebArtWork/code.webart.work"
FIREWALL=1
SWAP=1
NODE_MAJOR=24
PORT=53100
WEB=/var/www/ai-host
DATA=/var/lib/ai-host
WORK=/srv/ai-host
SITE=/etc/nginx/sites-available/ai-host

while [ $# -gt 0 ]; do
	case "$1" in
		--app) APP="${2:-}"; shift 2 ;;
		--no-firewall) FIREWALL=0; shift ;;
		--no-swap) SWAP=0; shift ;;
		-h|--help) sed -n '2,15p' "$0" 2>/dev/null || true; exit 0 ;;
		*) echo "Unknown option $1" >&2; exit 2 ;;
	esac
done

step() { printf '\n==> %s\n' "$1"; }

[ "$(id -u)" -eq 0 ] || { echo "Run it as root: curl ... | sudo bash" >&2; exit 1; }
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] || { echo "This script is for Ubuntu 24.04; found ${PRETTY_NAME:-unknown}." >&2; exit 1; }
[ "${VERSION_ID:-}" = "24.04" ] || echo "Warning: tested on Ubuntu 24.04, this is ${VERSION_ID:-unknown}."
[[ "$APP" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "--app takes owner/repo, got: $APP" >&2; exit 2; }
export DEBIAN_FRONTEND=noninteractive

step "System packages: nginx, certbot, ufw"
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg tar sudo nginx certbot python3-certbot-nginx ufw

step "Node.js ${NODE_MAJOR}"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt "$NODE_MAJOR" ]; then
	install -d -m 0755 /etc/apt/keyrings
	curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
	echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
	apt-get update -q
	apt-get install -y -q nodejs
fi
node --version

MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$SWAP" = 1 ] && [ "$MEM_MB" -lt 2000 ] && [ -z "$(swapon --show --noheadings)" ]; then
	step "Swap: ${MEM_MB} MB of memory, so 1 GB of swap for npm installs"
	fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
	grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

step "ai-host"
npm install -g --no-audit --no-fund "${AI_HOST_PACKAGE:-@wawjs/ai-host@latest}"
PKG="$(npm root -g)/@wawjs/ai-host"
AI_HOST_BIN="$(command -v ai-host)"
"$AI_HOST_BIN" --version

step "The ai user and its folders"
id -u ai >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin ai
install -d -o ai -g ai -m 0700 "$DATA"
install -d -o ai -g ai -m 0755 "$WORK"
install -o root -g root -m 0755 "$PKG/server/ai-host-domain" /usr/local/sbin/ai-host-domain
cat > /etc/sudoers.d/ai-host <<'SUDO'
# The ai-host service may add the site's domain to nginx and get its certificate, nothing else.
ai ALL=(root) NOPASSWD: /usr/local/sbin/ai-host-domain
SUDO
chmod 0440 /etc/sudoers.d/ai-host
visudo -cf /etc/sudoers.d/ai-host >/dev/null

step "The web app: ${APP} (gh-pages)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
if curl -fsSL "https://codeload.github.com/${APP}/tar.gz/refs/heads/gh-pages" -o "$TMP/app.tgz"; then
	mkdir "$TMP/app"
	tar -xzf "$TMP/app.tgz" -C "$TMP/app" --strip-components=1
	rm -rf "$WEB.new"
	mv "$TMP/app" "$WEB.new"
	rm -f "$WEB.new/CNAME"
	chmod -R a+rX "$WEB.new"
	rm -rf "$WEB.old"
	[ -d "$WEB" ] && mv "$WEB" "$WEB.old"
	mv "$WEB.new" "$WEB"
	rm -rf "$WEB.old"
else
	echo "Could not download the gh-pages branch of ${APP}; the web app stays as it was." >&2
	[ -d "$WEB" ] || { install -d -m 0755 "$WEB"; echo '<!doctype html><title>ai-host</title><p>The web app is missing: run setup.sh again.</p>' > "$WEB/index.html"; }
fi

step "nginx: the web app on this server's IP"
install -m 0644 "$PKG/server/nginx-ai-host.conf" /etc/nginx/snippets/ai-host.conf
install -m 0644 "$PKG/server/nginx-ai-host-proxy.conf" /etc/nginx/snippets/ai-host-proxy.conf
sed -i "s#http://127.0.0.1:53100#http://127.0.0.1:${PORT}#" /etc/nginx/snippets/ai-host.conf
cat > "$SITE" <<'NGINX'
# Any address of this server (its IP), over HTTP. The domain gets its own file with HTTPS
# (ai-host-domain-<domain>), made from the web app.
server {
	listen 80 default_server;
	listen [::]:80 default_server;
	server_name _;
	include snippets/ai-host.conf;
}
NGINX
ln -sf "$SITE" /etc/nginx/sites-enabled/ai-host
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable --now nginx
systemctl reload nginx

step "The ai-host service"
PUBLIC_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}' | head -1)"
cat > /etc/systemd/system/ai-host.service <<UNIT
[Unit]
Description=AI ITKP agent host (ai-host)
After=network-online.target
Wants=network-online.target

[Service]
User=ai
Group=ai
Environment=HOME=${DATA}
Environment=AI_HOST_ROOT=${DATA}
Environment=AI_HOST_WORKSPACES=${WORK}
Environment=AI_HOST_PORT=${PORT}
Environment=AI_HOST_PUBLIC_IP=${PUBLIC_IP}
Environment=NODE_ENV=production
ExecStart=${AI_HOST_BIN} serve
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable ai-host >/dev/null
systemctl restart ai-host
for _ in $(seq 1 30); do
	curl -fs "http://127.0.0.1:${PORT}/host/v1/info" >/dev/null && break
	sleep 1
done
curl -fs "http://127.0.0.1:${PORT}/host/v1/info" >/dev/null || { journalctl -u ai-host -n 30 --no-pager; echo "ai-host did not start." >&2; exit 1; }

if [ "$FIREWALL" = 1 ]; then
	step "Firewall: SSH, HTTP and HTTPS only"
	ufw allow OpenSSH >/dev/null
	ufw allow 'Nginx Full' >/dev/null
	ufw --force enable >/dev/null
	ufw status | sed -n '1,8p'
fi

KEY="$(runuser -u ai -- env AI_HOST_ROOT="$DATA" "$AI_HOST_BIN" key)"
step "Done"
cat <<DONE
Open http://${PUBLIC_IP:-<this server>}/computer and sign in to the server with this key:

  ${KEY}

(sudo ai-host key shows it again; sudo ai-host key --new replaces it.)
There: install an agent, give it a provider key, then set the domain. Point an A record of the domain
at ${PUBLIC_IP:-this server} first; the server then gets the HTTPS certificate itself.
Until the domain has HTTPS, the key and chats travel unencrypted: use the IP for testing only.
DONE
