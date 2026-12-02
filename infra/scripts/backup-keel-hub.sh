#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="${1:?usage: backup-keel-hub.sh SOURCE_DIR DEST_DIR}"
DEST_DIR="${2:?usage: backup-keel-hub.sh SOURCE_DIR DEST_DIR}"

if [[ "${KEEL_BACKUP_QUIESCED:-}" != "YES" ]]; then
  echo "Refusing to back up a live Hub. Stop/quiesce the service, then rerun with KEEL_BACKUP_QUIESCED=YES." >&2
  exit 1
fi

if [[ ! -d "$SOURCE_DIR" ]]; then
  echo "source Hub directory does not exist: $SOURCE_DIR" >&2
  exit 1
fi
SOURCE_REAL="$(realpath -e "$SOURCE_DIR")"
DEST_REAL="$(realpath -m "$DEST_DIR")"
if [[ "$DEST_REAL" == "$SOURCE_REAL" || "$DEST_REAL" == "$SOURCE_REAL"/* ]]; then
  echo "backup destination must not be inside the live Hub directory" >&2
  exit 1
fi
if [[ -e "$DEST_REAL" ]] && find "$DEST_REAL" -mindepth 1 -print -quit | grep -q .; then
  echo "backup destination must be absent or empty; refusing to overwrite an existing backup" >&2
  exit 1
fi
SOURCE_PARENT="$(dirname "$SOURCE_REAL")"
SOURCE_NAME="$(basename "$SOURCE_REAL")"
LOCK_DIR="$SOURCE_PARENT/.${SOURCE_NAME}.keel-cloud-backup.lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "another backup or restore is already using the Hub directory" >&2
  exit 1
fi
trap 'rmdir "$LOCK_DIR"' EXIT
install -d -m 0700 "$DEST_DIR"
umask 077
tar --xattrs --acls --numeric-owner --sort=name -czf "$DEST_DIR/keel-hub.tar.gz" -C "$SOURCE_REAL" .
sha256sum "$DEST_DIR/keel-hub.tar.gz" > "$DEST_DIR/SHA256SUMS"
stat -c 'source=%n\nbytes=%s\nmodified=%y' "$SOURCE_REAL" > "$DEST_DIR/metadata.txt"
chmod 0600 "$DEST_DIR/keel-hub.tar.gz" "$DEST_DIR/SHA256SUMS" "$DEST_DIR/metadata.txt"
echo "Backed up the complete Hub data directory to $DEST_DIR/keel-hub.tar.gz"
