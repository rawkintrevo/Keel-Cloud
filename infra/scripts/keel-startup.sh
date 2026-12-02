#!/usr/bin/env bash
set -euo pipefail

# Guest startup safety contract for a persistent Keel Hub.
DATA_DIR="${PI_DEVICE_HUB_DATA_DIR:-/var/lib/keel-hub}"
if ! mountpoint -q "$DATA_DIR"; then
  echo "Keel Cloud: persistent data mount is absent; refusing to start Hub" >&2
  exit 1
fi
if ! command -v keel >/dev/null 2>&1 && ! command -v pi-web-ui >/dev/null 2>&1; then
  echo "Keel Cloud: pinned upstream package is not installed; provisioning must install it once" >&2
  exit 1
fi
keel hub status --json
