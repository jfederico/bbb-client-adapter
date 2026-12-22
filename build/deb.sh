#!/bin/bash
# build/deb.sh — Build a .deb package for bbb-client-adapter.
#
# Run from the repo root after `npm run build` (dist/ must exist).
# Usage: bash build/deb.sh [--release]
# Output: artifacts/bbb-client-adapter_<version>_all.deb
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d dist ]; then
  echo "dist/ not found. Run 'npm run build' first." >&2
  exit 1
fi

# Release builds (--release, from a v<version> tag) use package.json's version.
# Other builds are dev builds of the next patch: <x.y.z+1>~dev<commit date UTC>.<sha>,
# which sorts above the last release and below the next one.
VERSION=$(node -p "require('./package.json').version")
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "package.json version must be x.y.z, got: ${VERSION}" >&2
  exit 1
fi
GIT_SHA=$(git rev-parse --short=7 HEAD)
if [ "${1:-}" = "--release" ]; then
  DEB_VERSION="${VERSION}"
else
  IFS=. read -r MAJOR MINOR PATCH <<< "$VERSION"
  COMMIT_DATE=$(TZ=UTC git log -1 --format=%cd --date=format-local:%Y%m%d%H%M)
  DEB_VERSION="${MAJOR}.${MINOR}.$((PATCH + 1))~dev${COMMIT_DATE}.${GIT_SHA}"
fi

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

# The BBB backends, reached through the internal nginx server on :3101 (no adapter loop).
UPSTREAM_ORIGIN=http://127.0.0.1:3101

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

# --- nginx configs for port 443 routing ---
# Internal backend server (adapter connects here, routes to BBB backends directly)
CONF_D="${PKG_DIR}/etc/nginx/conf.d"
mkdir -p "$CONF_D"
cat > "${CONF_D}/bbb-adapter-internal.conf" <<'NGINX'
server {
    listen 127.0.0.1:3101;
    large_client_header_buffers 16 64k;

    location /bigbluebutton {
        proxy_http_version 1.1;
        proxy_pass http://127.0.0.1:8090;
        proxy_redirect default;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Host $host;
        add_header P3P 'CP="No P3P policy available"';
    }

    location = /graphql {
        proxy_http_version 1.1;
        proxy_pass http://127.0.0.1:8378;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "Upgrade";
        proxy_read_timeout 6h;
        proxy_send_timeout 6h;
    }

    location /api/rest/ {
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_pass http://127.0.0.1:8185;
    }

    location /bigbluebutton/rtt-check {
        add_header X-Server-Epoch-Msec $msec;
        add_header X-Request-Id $request_id;
        add_header 'Access-Control-Allow-Origin' '*';
        add_header 'Access-Control-Expose-Headers' 'X-Server-Epoch-Msec,X-Request-Id';
        return 200 "";
    }
}
NGINX

# Adapter include for the main BBB site (join/create -> adapter)
BBB_NGINX="${PKG_DIR}/etc/bigbluebutton/nginx"
mkdir -p "$BBB_NGINX"
cat > "${BBB_NGINX}/adapter.nginx" <<'NGINX'
# bbb-client-adapter: route join and create through the adapter.
location = /bigbluebutton/api/join {
    proxy_pass http://127.0.0.1:3100;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $real_scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}

location = /bigbluebutton/api/create {
    proxy_pass http://127.0.0.1:3100;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $real_scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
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
/etc/nginx/conf.d/bbb-adapter-internal.conf
/etc/bigbluebutton/nginx/adapter.nginx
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
  # Override include_default.nginx to route /graphql through the adapter.
  # The standard graphql.nginx sends /graphql to :8378 (graphql-middleware);
  # we exclude it and route through the adapter, which relays to the internal
  # backend (:3101 -> :8378).
  INCLUDE_DEFAULT="/etc/bigbluebutton/nginx/include_default.nginx"
  if [ -f "$INCLUDE_DEFAULT" ] && \
     ! grep -q "adapter handles it" "$INCLUDE_DEFAULT" 2>/dev/null; then
    cp "$INCLUDE_DEFAULT" "${INCLUDE_DEFAULT}.bak-pre-adapter"

    {
      echo "# Standard BBB includes (graphql.nginx excluded — the adapter handles it)"
      for f in /usr/share/bigbluebutton/nginx/*.nginx; do
        base=$(basename "$f")
        case "$base" in
          graphql.nginx|bbb-html5.nginx.dev) continue ;;
        esac
        echo "include /usr/share/bigbluebutton/nginx/${base};"
      done
      cat <<'GRAPHQL'

location = /graphql {
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "Upgrade";
    proxy_set_header Host $host;
    proxy_pass http://127.0.0.1:3100;
    proxy_read_timeout 6h;
    proxy_send_timeout 6h;
    proxy_buffering off;
}

location /api/rest/meetingStaticData {
    auth_request /bigbluebutton/connection/checkGraphqlAuthorization;
    auth_request_set $meeting_id $sent_http_meeting_id;
    proxy_cache client_settings_cache;
    proxy_cache_key "$uri|$meeting_id";
    proxy_cache_use_stale updating;
    proxy_cache_valid 24h;
    proxy_cache_lock on;
    proxy_cache_lock_timeout 5s;
    proxy_cache_lock_age 10s;
    add_header X-Cached $upstream_cache_status;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_connect_timeout 3s;
    proxy_send_timeout 15s;
    proxy_read_timeout 30s;
    proxy_set_header Host $host;
    proxy_pass http://127.0.0.1:8185;
}

location /api/rest/userMetadata {
    auth_request /bigbluebutton/connection/checkGraphqlAuthorization;
    auth_request_set $meeting_id $sent_http_meeting_id;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_pass http://127.0.0.1:8185;
}
GRAPHQL
    } > "$INCLUDE_DEFAULT"
  fi

  # Remove the old :3443 site if upgrading from an older version
  rm -f /etc/nginx/sites-enabled/bbb-client-adapter

  # Reload nginx
  if systemctl is-active --quiet nginx; then
    nginx -t 2>/dev/null && systemctl reload nginx || true
  fi

  # Enable and start the adapter
  systemctl daemon-reload
  systemctl enable bbb-client-adapter.service
  systemctl restart bbb-client-adapter.service

  echo ""
  echo "bbb-client-adapter installed. Run the setup script to complete configuration:"
  echo "  sudo bash /usr/share/bbb-client-adapter/scripts/setup.sh"
fi
EOF
chmod 0755 "${PKG_DIR}/DEBIAN/postinst"

cat > "${PKG_DIR}/DEBIAN/prerm" <<'EOF'
#!/bin/bash
set -e
if [ "$1" = "remove" ]; then
  systemctl stop bbb-client-adapter.service || true
  systemctl disable bbb-client-adapter.service || true

  # Remove adapter nginx configs
  rm -f /etc/nginx/sites-enabled/bbb-client-adapter
  rm -f /etc/bigbluebutton/nginx/adapter.nginx
  rm -f /etc/nginx/conf.d/bbb-adapter-internal.conf

  # Restore include_default.nginx from backup
  if [ -f /etc/bigbluebutton/nginx/include_default.nginx.bak-pre-adapter ]; then
    mv /etc/bigbluebutton/nginx/include_default.nginx.bak-pre-adapter \
       /etc/bigbluebutton/nginx/include_default.nginx
  fi

  if systemctl is-active --quiet nginx; then
    nginx -t 2>/dev/null && systemctl reload nginx || true
  fi
fi
EOF
chmod 0755 "${PKG_DIR}/DEBIAN/prerm"

# --- Build the .deb ---
mkdir -p artifacts
dpkg-deb --root-owner-group --build "$PKG_DIR" "artifacts/bbb-client-adapter_${DEB_VERSION}_all.deb"
echo "Built: artifacts/bbb-client-adapter_${DEB_VERSION}_all.deb"
dpkg-deb --info "artifacts/bbb-client-adapter_${DEB_VERSION}_all.deb"
