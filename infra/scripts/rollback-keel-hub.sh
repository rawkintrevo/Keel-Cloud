#!/usr/bin/env bash
set -euo pipefail

# Recoverable rollback. The current data directory is moved aside instead of
# deleted, then the selected backup is restored into a clean destination.
BACKUP_DIR="${1:?usage: rollback-keel-hub.sh BACKUP_DIR ORIGINAL_RELEASE}"
ORIGINAL_RELEASE="${2:?usage: rollback-keel-hub.sh BACKUP_DIR ORIGINAL_RELEASE}"
DATA_DIR="${PI_DEVICE_HUB_DATA_DIR:-/var/lib/keel-hub}"
HUB_USER="${KEEL_HUB_USER:-keel}"

if [[ ! "$ORIGINAL_RELEASE" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "original release must be a pinned semantic version" >&2
  exit 1
fi
if [[ "${KEEL_ROLLBACK_CONFIRMED:-}" != "YES" ]]; then
  echo "Refusing rollback without KEEL_ROLLBACK_CONFIRMED=YES." >&2
  exit 1
fi
if [[ ! -d "$BACKUP_DIR" || ! -f "$BACKUP_DIR/keel-hub.tar.gz" ]]; then
  echo "complete backup directory is required: $BACKUP_DIR" >&2
  exit 1
fi
if ! id "$HUB_USER" >/dev/null 2>&1; then
  echo "Hub owner does not exist: $HUB_USER" >&2
  exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
QUARANTINE="${DATA_DIR}.upgrade-failed-$STAMP"

if [[ "${KEEL_ROLLBACK_QUIESCED:-}" != "YES" ]]; then
  echo "Stop/quiesce the Hub, then set KEEL_ROLLBACK_QUIESCED=YES." >&2
  exit 1
fi

npm install --global --ignore-scripts "keel-agent@$ORIGINAL_RELEASE"
if [[ -e "$DATA_DIR" ]]; then
  mv -- "$DATA_DIR" "$QUARANTINE"
fi
"$SCRIPT_DIR/restore-keel-hub.sh" "$BACKUP_DIR" "$DATA_DIR" "$HUB_USER"
runuser -u "$HUB_USER" -- env HOME="$DATA_DIR" XDG_RUNTIME_DIR="/run/user/$(id -u "$HUB_USER")" keel hub restart --allow-registration=false
runuser -u "$HUB_USER" -- env HOME="$DATA_DIR" XDG_RUNTIME_DIR="/run/user/$(id -u "$HUB_USER")" keel hub status --json

echo "Rollback completed for $ORIGINAL_RELEASE. The previous data directory was preserved at $QUARANTINE. Validate health before removing it."
