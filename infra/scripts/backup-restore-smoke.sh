#!/usr/bin/env bash
set -euo pipefail

# Local, disposable validation for the backup/restore safety contract.
# This never touches a real Hub directory or a cloud resource.
TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/keel-backup-smoke.XXXXXX")"
trap 'rm -rf -- "$TEST_ROOT"' EXIT

SOURCE_DIR="$TEST_ROOT/live"
BACKUP_DIR="$TEST_ROOT/backup"
RESTORE_DIR="$TEST_ROOT/restored"
OVERLAY_DIR="$TEST_ROOT/overlay"
USER_NAME="$(id -un)"

install -d -m 0700 "$SOURCE_DIR"
printf 'persistent-account-state\n' > "$SOURCE_DIR/accounts.json"
install -d -m 0700 "$SOURCE_DIR/history"
printf 'append-log-entry\n' > "$SOURCE_DIR/history/events.log"

if KEEL_BACKUP_QUIESCED=YES infra/scripts/backup-keel-hub.sh "$SOURCE_DIR" "$BACKUP_DIR" >/dev/null 2>&1; then
  :
else
  echo "backup smoke failed: a quiesced source was rejected" >&2
  exit 1
fi

infra/scripts/restore-keel-hub.sh "$BACKUP_DIR" "$RESTORE_DIR" "$USER_NAME" >/dev/null
cmp "$SOURCE_DIR/accounts.json" "$RESTORE_DIR/accounts.json"
cmp "$SOURCE_DIR/history/events.log" "$RESTORE_DIR/history/events.log"

install -d -m 0700 "$OVERLAY_DIR"
printf 'existing-data\n' > "$OVERLAY_DIR/keep.txt"
if infra/scripts/restore-keel-hub.sh "$BACKUP_DIR" "$OVERLAY_DIR" "$USER_NAME" >/dev/null 2>&1; then
  echo "backup smoke failed: restore overlaid a non-empty destination" >&2
  exit 1
fi

if infra/scripts/backup-keel-hub.sh "$SOURCE_DIR" "$SOURCE_DIR/nested-backup" >/dev/null 2>&1; then
  echo "backup smoke failed: nested backup destination was accepted" >&2
  exit 1
fi

echo "Backup/restore safety smoke passed: checksum, data preservation, empty-destination and nesting guards verified."
