#!/bin/bash
# build/deb.sh — Build a .deb package for bbb-client-adapter.
#
# Run from the repo root after `npm run build` (dist/ must exist).
# Output: artifacts/bbb-client-adapter_<version>_all.deb
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d dist ]; then
  echo "dist/ not found. Run 'npm run build' first." >&2
  exit 1
fi

# Version from package.json
VERSION=$(node -p "require('./package.json').version")
GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
DEB_VERSION="${VERSION}"

echo "Building bbb-client-adapter ${DEB_VERSION} (${GIT_SHA})"

PKG_DIR=$(mktemp -d)
trap 'rm -rf "$PKG_DIR"' EXIT

# --- Application: /usr/share/bbb-client-adapter/ ---
APP_DIR="${PKG_DIR}/usr/share/bbb-client-adapter"
mkdir -p "$APP_DIR"

# dist/ (the built JS)
cp -a dist "$APP_DIR/"

# Production node_modules only
cp package.json package-lock.json "$APP_DIR/"
(cd "$APP_DIR" && npm ci --omit=dev --ignore-scripts 2>&1 | tail -3)
rm "$APP_DIR/package-lock.json"

# --- Configuration: /etc/bigbluebutton/bbb-client-adapter.env ---
CONF_DIR="${PKG_DIR}/etc/bigbluebutton"
mkdir -p "$CONF_DIR"
cat > "${CONF_DIR}/bbb-client-adapter.env" <<'ENVFILE'
# bbb-client-adapter configuration.
# See /usr/share/doc/bbb-client-adapter/profiles/ for stock and loco examples.

# The BBB server this adapter sits in front of (default: same host over HTTPS).
UPSTREAM_ORIGIN=https://127.0.0.1

# Which contract changes the server implements (empty = stock server, all = loco).
# ADAPTER_SERVER_CHANGES=

# Clients the adapter serves or points to. Format: name=path[,name=path,...]
ADAPTER_CLIENTS=conformance=/html5client/?client=conformance,meet=/meet/

# Serve Meet from the bbb-client-meet package's web root.
ADAPTER_STATIC=/meet/=/var/www/bbb-client-meet/meet

# Port the adapter listens on (nginx proxies to this).
ADAPTER_PORT=3100
ENVFILE

# --- Profile examples ---
DOC_DIR="${PKG_DIR}/usr/share/doc/bbb-client-adapter/profiles"
mkdir -p "$DOC_DIR"
cp profiles/*.env "$DOC_DIR/" 2>/dev/null || true

# --- Setup script ---
SCRIPTS_DIR="${PKG_DIR}/usr/share/bbb-client-adapter/scripts"
mkdir -p "$SCRIPTS_DIR"
cp scripts/setup.sh "$SCRIPTS_DIR/" 2>/dev/null || true
chmod +x "$SCRIPTS_DIR/setup.sh" 2>/dev/null || true

# --- systemd unit ---
UNIT_DIR="${PKG_DIR}/lib/systemd/system"
mkdir -p "$UNIT_DIR"
cat > "${UNIT_DIR}/bbb-client-adapter.service" <<'UNIT'
[Unit]
Description=BigBlueButton Client Adapter
After=network.target nginx.service
Wants=nginx.service

[Service]
Type=simple
User=bigbluebutton-adapter
Group=bigbluebutton-adapter
EnvironmentFile=/etc/bigbluebutton/bbb-client-adapter.env
ExecStart=/usr/bin/node /usr/share/bbb-client-adapter/dist/server.js
Restart=on-failure
RestartSec=5
# The adapter talks to the local BBB server over HTTPS with a self-signed cert.
Environment=NODE_TLS_REJECT_UNAUTHORIZED=0

[Install]
WantedBy=multi-user.target
UNIT

# --- nginx site ---
NGINX_DIR="${PKG_DIR}/etc/nginx/sites-available"
mkdir -p "$NGINX_DIR"
cat > "${NGINX_DIR}/bbb-client-adapter" <<'NGINX'
# bbb-client-adapter: reverse proxy to the adapter on :3443 (HTTPS).
# The postinst script fills in server_name and ssl_certificate paths.
map $http_upgrade $adapter_connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 3443 ssl http2;
  listen [::]:3443 ssl http2;
  server_name _;

  ssl_certificate     /etc/letsencrypt/live/_/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/_/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;

  client_max_body_size 100m;

  location / {
    proxy_pass http://127.0.0.1:3100;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $adapter_connection_upgrade;
    proxy_read_timeout 6h;
    proxy_send_timeout 6h;
    proxy_buffering off;
  }
}
NGINX

# --- DEBIAN control ---
mkdir -p "${PKG_DIR}/DEBIAN"
chmod 0755 "${PKG_DIR}/DEBIAN"

INSTALLED_SIZE=$(du -sk "$PKG_DIR" | cut -f1)

cat > "${PKG_DIR}/DEBIAN/control" <<EOF
Package: bbb-client-adapter
Version: ${DEB_VERSION}
Architecture: all
Maintainer: Jesus Federico <jfederico@gmail.com>
Installed-Size: ${INSTALLED_SIZE}
Depends: nodejs (>= 22), nginx
Suggests: bbb-client-meet
Description: BigBlueButton client contract adapter
 A gateway that implements the BigBlueButton client contract in front of
 an unmodified BBB 4.0 server, allowing alternative clients to connect.
Homepage: https://github.com/jfederico/bbb-client-adapter
EOF

cat > "${PKG_DIR}/DEBIAN/conffiles" <<EOF
/etc/bigbluebutton/bbb-client-adapter.env
/etc/nginx/sites-available/bbb-client-adapter
EOF

cat > "${PKG_DIR}/DEBIAN/preinst" <<'EOF'
#!/bin/bash
set -e
# Create the service user if it does not exist
if ! id -u bigbluebutton-adapter >/dev/null 2>&1; then
  adduser --system --group --no-create-home --quiet bigbluebutton-adapter
fi
EOF
chmod 0755 "${PKG_DIR}/DEBIAN/preinst"

cat > "${PKG_DIR}/DEBIAN/postinst" <<'EOF'
#!/bin/bash
set -e
if [ "$1" = "configure" ]; then
  SITE=/etc/nginx/sites-available/bbb-client-adapter

  # Fill in server_name and certificate paths.
  # Get the hostname from the bigbluebutton nginx site, or the system hostname.
  BBB_SITE=/etc/nginx/sites-enabled/bigbluebutton
  HOST=""
  if [ -f "$BBB_SITE" ]; then
    HOST=$(grep -m1 'server_name ' "$BBB_SITE" | sed 's/.*server_name\s\+//;s/\s*;\s*$//')
  fi
  HOST="${HOST:-$(hostname -f)}"

  # Look for certs: first in the BBB nginx site, then Let's Encrypt, then snakeoil.
  CERT="" KEY=""
  if [ -f "$BBB_SITE" ]; then
    CERT=$(grep -m1 '^\s*ssl_certificate ' "$BBB_SITE" | sed 's/.*ssl_certificate\s\+//;s/\s*;\s*$//')
    KEY=$(grep -m1 '^\s*ssl_certificate_key ' "$BBB_SITE" | sed 's/.*ssl_certificate_key\s\+//;s/\s*;\s*$//')
  fi
  if [ -z "$CERT" ] && [ -d "/etc/letsencrypt/live/${HOST}" ]; then
    CERT="/etc/letsencrypt/live/${HOST}/fullchain.pem"
    KEY="/etc/letsencrypt/live/${HOST}/privkey.pem"
  fi
  if [ -z "$CERT" ]; then
    CERT="/etc/ssl/certs/ssl-cert-snakeoil.pem"
    KEY="/etc/ssl/private/ssl-cert-snakeoil.key"
  fi

  # Always write the current values (the file is a conffile, so dpkg
  # will ask before overwriting manual edits on upgrade).
  sed -i "s|^\(\s*\)server_name .*|\\1server_name ${HOST};|" "$SITE"
  sed -i "s|^\(\s*\)ssl_certificate .*|\\1ssl_certificate ${CERT};|" "$SITE"
  sed -i "s|^\(\s*\)ssl_certificate_key .*|\\1ssl_certificate_key ${KEY};|" "$SITE"

  # Enable the site
  ln -sf "$SITE" /etc/nginx/sites-enabled/bbb-client-adapter

  # Reload nginx
  if systemctl is-active --quiet nginx; then
    systemctl reload nginx || true
  fi

  # Enable and start the adapter
  systemctl daemon-reload
  systemctl enable bbb-client-adapter.service
  systemctl restart bbb-client-adapter.service
fi
EOF
chmod 0755 "${PKG_DIR}/DEBIAN/postinst"

cat > "${PKG_DIR}/DEBIAN/prerm" <<'EOF'
#!/bin/bash
set -e
if [ "$1" = "remove" ]; then
  systemctl stop bbb-client-adapter.service || true
  systemctl disable bbb-client-adapter.service || true
  rm -f /etc/nginx/sites-enabled/bbb-client-adapter
  if systemctl is-active --quiet nginx; then
    systemctl reload nginx || true
  fi
fi
EOF
chmod 0755 "${PKG_DIR}/DEBIAN/prerm"

# --- Build the .deb ---
mkdir -p artifacts
dpkg-deb --root-owner-group --build "$PKG_DIR" "artifacts/bbb-client-adapter_${DEB_VERSION}_all.deb"
echo "Built: artifacts/bbb-client-adapter_${DEB_VERSION}_all.deb"
dpkg-deb --info "artifacts/bbb-client-adapter_${DEB_VERSION}_all.deb"
