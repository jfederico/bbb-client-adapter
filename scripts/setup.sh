#!/bin/bash
# bbb-client-adapter-setup — Configure the BBB server for the adapter and Meet.
#
# Run after installing bbb-client-adapter (and optionally bbb-client-meet).
# This script:
# 1. Detects the hostname and adapter mode (stock or loco)
# 2. Writes the required bbb-web.properties overrides
# 3. Verifies the nginx sites are enabled
# 4. Restarts BBB and the adapter
#
# Usage: sudo bbb-client-adapter-setup [--loco]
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
BBB_SITE="/etc/nginx/sites-enabled/bigbluebutton"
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

# Allow clients to override settings on create (needed for contract tests)
set_prop "allowOverrideClientSettingsOnCreateCall" "true"

# Build allowedClientUrls
ALLOWED="html5=https://${HOST}/html5client/join"

if [ "$HAS_ADAPTER" = true ]; then
  ALLOWED="${ALLOWED},conformance=https://${HOST}:3443/html5client/?client=conformance"
  if [ "$HAS_MEET" = true ]; then
    ALLOWED="${ALLOWED},meet=https://${HOST}:3443/meet/"
  fi
elif [ "$HAS_MEET" = true ]; then
  # Meet without adapter (loco server or direct)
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
echo "--- Checking nginx sites ---"
if [ "$HAS_ADAPTER" = true ]; then
  if [ -L /etc/nginx/sites-enabled/bbb-client-adapter ]; then
    echo "  bbb-client-adapter nginx site: enabled (:3443)"
  else
    ln -sf /etc/nginx/sites-available/bbb-client-adapter /etc/nginx/sites-enabled/
    echo "  bbb-client-adapter nginx site: enabled (was missing, linked now)"
  fi
fi

if [ "$HAS_MEET" = true ] && [ -f /etc/bigbluebutton/nginx/meet.nginx ]; then
  echo "  meet.nginx: present (/meet/ on the hostname)"
fi

# --- Restart ---
echo "--- Restarting services ---"
if [ "$HAS_ADAPTER" = true ]; then
  systemctl restart bbb-client-adapter
  echo "  bbb-client-adapter: restarted"
fi

nginx -t 2>/dev/null && systemctl reload nginx
echo "  nginx: reloaded"

bbb-conf --restart >/dev/null 2>&1 || true
echo "  BigBlueButton: restarted"

# --- Summary ---
echo ""
echo "=== Setup complete ==="
echo ""
if [ "$HAS_ADAPTER" = true ]; then
  echo "  Adapter:  https://${HOST}:3443/"
fi
if [ "$HAS_MEET" = true ] && [ "$HAS_ADAPTER" = true ]; then
  echo "  Meet:     https://${HOST}:3443/meet/  (through the adapter)"
  echo "            https://${HOST}/meet/        (direct, served by nginx)"
elif [ "$HAS_MEET" = true ]; then
  echo "  Meet:     https://${HOST}/meet/"
fi
echo ""
echo "  Create a meeting with Meet as the default client:"
if [ "$HAS_ADAPTER" = true ]; then
  echo "    meta_bbb-default-client-url=https://${HOST}:3443/meet/"
else
  echo "    meta_bbb-default-client-url=https://${HOST}/meet/"
fi
