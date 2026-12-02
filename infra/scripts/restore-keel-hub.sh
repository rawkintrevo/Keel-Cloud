#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="${1:?usage: restore-keel-hub.sh BACKUP_DIR DEST_DIR OWNER}"
DEST_DIR="${2:?usage: restore-keel-hub.sh BACKUP_DIR DEST_DIR OWNER}"
OWNER="${3:?usage: restore-keel-hub.sh BACKUP_DIR DEST_DIR OWNER}"

ARCHIVE="$SOURCE_DIR/keel-hub.tar.gz"
if [[ ! -f "$ARCHIVE" ]]; then
  echo "backup archive does not exist: $ARCHIVE" >&2
  exit 1
fi
if ! id "$OWNER" >/dev/null 2>&1; then
  echo "restore owner does not exist: $OWNER" >&2
  exit 1
fi
SOURCE_REAL="$(realpath -e "$SOURCE_DIR")"
DEST_REAL="$(realpath -m "$DEST_DIR")"
if [[ "$DEST_REAL" == "$SOURCE_REAL" || "$DEST_REAL" == "$SOURCE_REAL"/* ]]; then
  echo "restore destination must not be the backup directory or one of its children" >&2
  exit 1
fi
if ! tar -tzf "$ARCHIVE" | awk 'index($0, "/") == 1 || $0 == ".." || index($0, "../") == 1 || index($0, "/../") > 0 {bad=1} END {exit bad}'; then
  echo "backup contains an unsafe archive path" >&2
  exit 1
fi
if [[ -e "$DEST_REAL" ]] && [[ ! -d "$DEST_REAL" ]]; then
  echo "restore destination must be a directory path" >&2
  exit 1
fi
if [[ -d "$DEST_REAL" ]] && find "$DEST_REAL" -mindepth 1 -print -quit | grep -q .; then
  echo "restore destination must be empty; refusing to overlay existing Hub data" >&2
  exit 1
fi
LOCK_DIR="${DEST_REAL}.keel-cloud-restore.lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "another restore is already using the destination" >&2
  exit 1
fi
trap 'rmdir "$LOCK_DIR"' EXIT
install -d -m 0700 "$DEST_REAL"
if [[ -f "$SOURCE_DIR/SHA256SUMS" ]]; then
  (cd "$SOURCE_REAL" && sha256sum --check SHA256SUMS)
fi
tar --xattrs --acls --numeric-owner --keep-directory-symlink -xzf "$ARCHIVE" -C "$DEST_REAL"
chown -R --no-dereference "$OWNER:$OWNER" "$DEST_REAL"
chmod 0700 "$DEST_REAL"
echo "Restored Hub data to $DEST_REAL. Verify the upstream release and mount before starting the service."
