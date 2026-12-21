#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
scripts=(
  backup-keel-hub.sh
  restore-keel-hub.sh
  upgrade-keel-hub.sh
  rollback-keel-hub.sh
  build-keel-persistence.sh
  create-local-vm.sh
  setup-keel-desktop.sh
  keel-startup.sh
)

for script in "${scripts[@]}"; do
  path="$SCRIPT_DIR/$script"
  test -f "$path"
  bash -n "$path"
done

test -f "$SCRIPT_DIR/../../tests/live/keel-cloud-live-smoke.sh"
bash -n "$SCRIPT_DIR/../../tests/live/keel-cloud-live-smoke.sh"

echo "Operational script syntax and file-presence checks passed."
