#!/usr/bin/env bash
set -euo pipefail

# Controlled, pinned Keel upgrade. This script requires the operator to stop or
# quiesce the Hub first; it never silently interrupts a running service.
TARGET_RELEASE="${1:?usage: upgrade-keel-hub.sh TARGET_RELEASE BACKUP_ROOT CURRENT_RELEASE}"
BACKUP_ROOT="${2:?usage: upgrade-keel-hub.sh TARGET_RELEASE BACKUP_ROOT CURRENT_RELEASE}"
CURRENT_RELEASE="${3:?usage: upgrade-keel-hub.sh TARGET_RELEASE BACKUP_ROOT CURRENT_RELEASE}"
DATA_DIR="${PI_DEVICE_HUB_DATA_DIR:-/var/lib/keel-hub}"
HUB_USER="${KEEL_HUB_USER:-keel}"
HEALTH_URL="${KEEL_HEALTH_URL:-}"

if [[ ! "$TARGET_RELEASE" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ! "$CURRENT_RELEASE" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "target and current releases must be pinned semantic versions" >&2
  exit 1
fi
if [[ "$TARGET_RELEASE" == "$CURRENT_RELEASE" ]]; then
  echo "target release is already installed: $TARGET_RELEASE" >&2
  exit 1
fi
if [[ "${KEEL_UPGRADE_QUIESCED:-}" != "YES" ]]; then
  echo "Refusing to upgrade a running Hub. Stop/quiesce it, then set KEEL_UPGRADE_QUIESCED=YES." >&2
  exit 1
fi
if [[ ! -d "$DATA_DIR" ]]; then
  echo "Hub data directory does not exist: $DATA_DIR" >&2
  exit 1
fi
if ! id "$HUB_USER" >/dev/null 2>&1; then
  echo "Hub owner does not exist: $HUB_USER" >&2
  exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="$BACKUP_ROOT/keel-hub-before-$TARGET_RELEASE-$STAMP"
install -d -m 0700 "$BACKUP_ROOT"

echo "Creating a complete backup at $BACKUP_DIR"
KEEL_BACKUP_QUIESCED=YES "$SCRIPT_DIR/backup-keel-hub.sh" "$DATA_DIR" "$BACKUP_DIR"
echo "Installing pinned Keel release $TARGET_RELEASE"
npm install --global --ignore-scripts "keel-agent@$TARGET_RELEASE"

runuser -u "$HUB_USER" -- env HOME="$DATA_DIR" XDG_RUNTIME_DIR="/run/user/$(id -u "$HUB_USER")" keel hub restart --allow-registration=false
runuser -u "$HUB_USER" -- env HOME="$DATA_DIR" XDG_RUNTIME_DIR="/run/user/$(id -u "$HUB_USER")" keel hub status --json

if [[ -n "$HEALTH_URL" ]]; then
  curl --fail --silent --show-error --max-time 20 "$HEALTH_URL" >/dev/null
fi

echo "Upgrade completed for $TARGET_RELEASE. Keep the backup until post-upgrade validation is complete: $BACKUP_DIR"
