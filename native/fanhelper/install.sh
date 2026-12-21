#!/bin/bash
# install.sh — install maccleaner-fanhelperd as a root LaunchDaemon.
#
# Designed to be run AS ROOT by a single osascript admin prompt from the app:
#
#   osascript -e 'do shell script "/path/to/install.sh /path/to/binary <uid>" \
#                 with administrator privileges'
#
# Arguments:
#   $1  path to the built maccleaner-fanhelperd binary (required)
#   $2  uid to authorize as the non-root client (optional; defaults to the
#       console user / SUDO_UID). This uid is recorded so the daemon accepts
#       socket connections only from root or this user (verified via
#       getpeereid()).
#
# Steps: copy binary -> /Library/PrivilegedHelperTools, plist ->
# /Library/LaunchDaemons, chown root:wheel, chmod, write allowed-uid, write a
# newsyslog.d log-rotation drop-in, then launchctl bootstrap.
set -euo pipefail

LABEL="com.dronx.maccleaner.fanhelper"
HELPER_DST="/Library/PrivilegedHelperTools/${LABEL}"
PLIST_DST="/Library/LaunchDaemons/${LABEL}.plist"
SUPPORT_DIR="/Library/Application Support/${LABEL}"
ALLOWED_UID_FILE="${SUPPORT_DIR}/allowed-uid"
SOCKET="/var/run/${LABEL}.sock"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "install.sh must be run as root" >&2
  exit 1
fi

# --- resolve arguments -------------------------------------------------------
BIN_SRC="${1:-}"
if [ -z "$BIN_SRC" ] || [ ! -f "$BIN_SRC" ]; then
  # Fall back to a sibling ./build/ binary next to this script.
  if [ -f "${SCRIPT_DIR}/build/maccleaner-fanhelperd" ]; then
    BIN_SRC="${SCRIPT_DIR}/build/maccleaner-fanhelperd"
  else
    echo "usage: install.sh <path-to-binary> [uid]" >&2
    exit 1
  fi
fi

# Determine the uid to authorize.
CLIENT_UID="${2:-}"
if [ -z "$CLIENT_UID" ]; then
  CLIENT_UID="${SUDO_UID:-}"
fi
if [ -z "$CLIENT_UID" ]; then
  # Console user (the logged-in GUI user).
  CLIENT_UID="$(stat -f '%u' /dev/console 2>/dev/null || echo '')"
fi
if [ -z "$CLIENT_UID" ] || ! [[ "$CLIENT_UID" =~ ^[0-9]+$ ]]; then
  echo "invalid or missing numeric client uid; pass a numeric uid as arg 2" >&2
  exit 1
fi

echo "Installing ${LABEL} (authorizing uid ${CLIENT_UID})"

# --- stop any running instance BEFORE replacing binary/plist -----------------
launchctl bootout system "$PLIST_DST" 2>/dev/null || launchctl bootout "system/${LABEL}" 2>/dev/null || true
# Wait briefly for launchd teardown so bootstrap doesn't race bootout.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if ! launchctl print "system/${LABEL}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
rm -f "$SOCKET" 2>/dev/null || true

# --- install binary & plist atomically (never follow symlinks or truncate mapped binary) ---
mkdir -p "$(dirname "$HELPER_DST")"
install -o root -g wheel -m 544 "$BIN_SRC" "$HELPER_DST"
install -o root -g wheel -m 644 "${SCRIPT_DIR}/${LABEL}.plist" "$PLIST_DST"

# --- write allowed-uid -------------------------------------------------------
mkdir -p "$SUPPORT_DIR"
chown root:wheel "$SUPPORT_DIR"
chmod 755 "$SUPPORT_DIR"
TMP_UID="$(mktemp "${SUPPORT_DIR}/.allowed-uid.XXXXXX")"
printf '%s\n' "$CLIENT_UID" > "$TMP_UID"
chown root:wheel "$TMP_UID"
chmod 644 "$TMP_UID"
mv -f "$TMP_UID" "$ALLOWED_UID_FILE"

# --- newsyslog drop-in -------------------------------------------------------
# The LaunchDaemon appends stderr to /var/log/... forever; without rotation a
# rejection flood or a chatty daemon would grow it unbounded. newsyslog picks
# this drop-in up automatically (no daemon cooperation needed): rotate at
# 1 MB (1024 KB), keep 3 rotated files.
NEWSYSLOG_CONF="/etc/newsyslog.d/${LABEL}.conf"
TMP_NEWSYSLOG="$(mktemp "/etc/newsyslog.d/.${LABEL}.XXXXXX")"
cat > "$TMP_NEWSYSLOG" <<'EOF'
# logfilename                                [owner:group] mode count size when  flags
/var/log/com.dronx.maccleaner.fanhelper.log                 644  3     1024 *     J
EOF
chown root:wheel "$TMP_NEWSYSLOG"
chmod 644 "$TMP_NEWSYSLOG"
mv -f "$TMP_NEWSYSLOG" "$NEWSYSLOG_CONF"

# --- (re)bootstrap the daemon ------------------------------------------------
launchctl enable "system/${LABEL}" 2>/dev/null || true
if ! launchctl bootstrap system "$PLIST_DST"; then
  sleep 0.5
  launchctl bootstrap system "$PLIST_DST"
fi
launchctl kickstart -k "system/${LABEL}" 2>/dev/null || true

echo "Installed. Daemon socket: ${SOCKET}"
