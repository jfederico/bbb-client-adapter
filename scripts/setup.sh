#!/bin/bash
# bbb-client-adapter-setup — Configure a BBB server for the adapter and Meet.
#
# Run after installing bbb-client-adapter (and optionally bbb-client-meet).
# This script:
# 1. Detects the hostname and adapter mode (stock or loco)
# 2. Configures nginx to route join/create/graphql through the adapter on :443
# 3. Writes the required bbb-web.properties overrides
# 4. Restarts BBB and the adapter
#
# Usage: sudo bash setup.sh [--loco]
set -euo pipefail

LOCO=false
if [ "${1:-}" = "--loco" ]; then
  LOCO=true
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "This script must be run as root (sudo)." >&2
  exit 1
fi

# --- Detect hostname ---
HOST=""
BBB_SITE="/etc/nginx/sites-available/bigbluebutton"
if [ -f "$BBB_SITE" ]; then
  HOST=$(grep -m1 'server_name ' "$BBB_SITE" | sed 's/.*server_name\s\+//;s/\s*;\s*$//')
fi
HOST="${HOST:-$(hostname -f)}"
echo "Hostname: ${HOST}"

# --- Check what's installed ---
HAS_ADAPTER=false
HAS_MEET=false
dpkg -l bbb-client-adapter 2>/dev/null | grep -q '^ii' && HAS_ADAPTER=true
dpkg -l bbb-client-meet 2>/dev/null | grep -q '^ii' && HAS_MEET=true

echo "Adapter installed: ${HAS_ADAPTER}"
echo "Meet installed: ${HAS_MEET}"

# --- Configure nginx for port 443 routing ---
if [ "$HAS_ADAPTER" = true ]; then
  echo "--- Configuring nginx (port 443 routing) ---"

  # 1. Internal backend server for the adapter's upstream.
  #    Routes to BBB backends directly, without the adapter include.
  #    The adapter connects here (UPSTREAM_ORIGIN=http://127.0.0.1:3101).
  cat > /etc/nginx/conf.d/bbb-adapter-internal.conf <<'NGINX'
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
  echo "  /etc/nginx/conf.d/bbb-adapter-internal.conf: written (:3101)"

  # 2. Adapter nginx include in the main BBB site.
  #    Exact-match locations take priority over the prefix match in web.nginx.
  cat > /etc/bigbluebutton/nginx/adapter.nginx <<'NGINX'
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
  echo "  /etc/bigbluebutton/nginx/adapter.nginx: written (join, create)"

  # 3. Override include_default.nginx to route /graphql through the adapter.
  #    The standard graphql.nginx sends /graphql to :8378 (graphql-middleware);
  #    we exclude it and route through the adapter instead, which relays to
  #    the internal backend (:3101 -> :8378).
  if [ -f /etc/bigbluebutton/nginx/include_default.nginx ] && \
     ! grep -q "adapter handles it" /etc/bigbluebutton/nginx/include_default.nginx 2>/dev/null; then
    cp /etc/bigbluebutton/nginx/include_default.nginx \
       /etc/bigbluebutton/nginx/include_default.nginx.bak-pre-adapter
  fi

  {
    echo "# Standard BBB includes (graphql.nginx excluded — the adapter handles it)"
    for f in /usr/share/bigbluebutton/nginx/*.nginx; do
      base=$(basename "$f")
      case "$base" in
        graphql.nginx|bbb-html5.nginx.dev) continue ;;
      esac
      echo "include /usr/share/bigbluebutton/nginx/${base};"
    done
  } > /etc/bigbluebutton/nginx/include_default.nginx

  cat >> /etc/bigbluebutton/nginx/include_default.nginx <<'INCEOF'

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
INCEOF
  echo "  /etc/bigbluebutton/nginx/include_default.nginx: written (graphql -> adapter)"

  # 4. Disable the old :3443 server block (if present)
  if [ -L /etc/nginx/sites-enabled/bbb-client-adapter ]; then
    rm -f /etc/nginx/sites-enabled/bbb-client-adapter
    echo "  :3443 server block: disabled"
  fi
fi

# --- Write bbb-web.properties overrides ---
BBB_WEB_PROPS="/etc/bigbluebutton/bbb-web.properties"
touch "$BBB_WEB_PROPS"

set_prop() {
  local key="$1" val="$2"
  if grep -q "^${key}=" "$BBB_WEB_PROPS" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$BBB_WEB_PROPS"
  else
    echo "${key}=${val}" >> "$BBB_WEB_PROPS"
  fi
}

echo "--- Configuring bbb-web.properties ---"

set_prop "allowOverrideClientSettingsOnCreateCall" "true"

# Build allowedClientUrls — all on port 443, no :3443
ALLOWED="html5=https://${HOST}/html5client/join"

if [ "$HAS_ADAPTER" = true ]; then
  ALLOWED="${ALLOWED},conformance=https://${HOST}/html5client/?client=conformance"
  if [ "$HAS_MEET" = true ]; then
    ALLOWED="${ALLOWED},meet=https://${HOST}/meet/"
  fi
elif [ "$HAS_MEET" = true ]; then
  ALLOWED="${ALLOWED},meet=https://${HOST}/meet/"
fi

set_prop "allowedClientUrls" "$ALLOWED"
echo "  allowedClientUrls=${ALLOWED}"

# --- Adapter profile ---
if [ "$HAS_ADAPTER" = true ]; then
  ADAPTER_ENV="/etc/bigbluebutton/bbb-client-adapter.env"
  if [ "$LOCO" = true ]; then
    echo "--- Writing adapter profile: loco ---"
    if [ -f /usr/share/doc/bbb-client-adapter/profiles/loco.env ]; then
      cp /usr/share/doc/bbb-client-adapter/profiles/loco.env "$ADAPTER_ENV"
    fi
  else
    # Point upstream to the internal backend (not haproxy)
    if grep -q "^UPSTREAM_ORIGIN=" "$ADAPTER_ENV" 2>/dev/null; then
      sed -i 's|^UPSTREAM_ORIGIN=.*|UPSTREAM_ORIGIN=http://127.0.0.1:3101|' "$ADAPTER_ENV"
    fi

    # Ensure Meet is in the client list and static path
    if [ "$HAS_MEET" = true ]; then
      if ! grep -q "meet=" "$ADAPTER_ENV" 2>/dev/null; then
        sed -i 's|^ADAPTER_CLIENTS=\(.*\)|ADAPTER_CLIENTS=\1,meet=/meet/|' "$ADAPTER_ENV"
      fi
      if ! grep -q "^ADAPTER_STATIC=" "$ADAPTER_ENV" 2>/dev/null; then
        echo "ADAPTER_STATIC=/meet/=/var/www/bbb-client-meet/meet" >> "$ADAPTER_ENV"
      fi
    fi
  fi
fi

# --- Verify nginx ---
echo "--- Checking nginx ---"
if [ "$HAS_MEET" = true ] && [ -f /etc/bigbluebutton/nginx/meet.nginx ]; then
  echo "  meet.nginx: present (/meet/ on the hostname)"
fi

nginx -t 2>/dev/null
echo "  nginx config: valid"

# --- Restart ---
echo "--- Restarting services ---"
if [ "$HAS_ADAPTER" = true ]; then
  systemctl restart bbb-client-adapter
  echo "  bbb-client-adapter: restarted"
fi

systemctl reload nginx
echo "  nginx: reloaded"

bbb-conf --restart >/dev/null 2>&1 || true
echo "  BigBlueButton: restarted"

# --- Summary ---
echo ""
echo "=== Setup complete ==="
echo ""
if [ "$HAS_MEET" = true ]; then
  echo "  Meet:     https://${HOST}/meet/"
fi
if [ "$HAS_ADAPTER" = true ]; then
  echo "  Adapter:  routing through port 443 (join, create, graphql)"
fi
echo ""
echo "  Create a meeting with Meet as the default client:"
echo "    meta_bbb-default-client-url=https://${HOST}/meet/"
