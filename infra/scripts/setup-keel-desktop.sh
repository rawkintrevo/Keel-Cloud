#!/usr/bin/env bash
# Standalone installer for one Keel device per Ubuntu desktop user.
set -euo pipefail
die() { echo "$*" >&2; exit 1; }

[[ $EUID != 0 ]] || die "Run as your desktop user, without sudo."
unit="$HOME/.config/systemd/user/keel-desktop.service"
state="$HOME/keel-desktop"
prefix="$HOME/.local/share/keel-desktop/0.128.0"
[[ ! -e "$unit" && ! -L "$unit" && ! -e "$state" ]] ||
  die "Existing Keel desktop installation found. Check systemctl --user status keel-desktop."
systemctl --user is-active --quiet graphical-session.target ||
  die "Log into the Ubuntu desktop using Xorg first."
session=$(systemctl --user show-environment)
grep -q '^DISPLAY=.' <<<"$session" && grep -q '^XAUTHORITY=.' <<<"$session" &&
  ! grep -q '^XDG_SESSION_TYPE=wayland' <<<"$session" ||
  die "Select Ubuntu on Xorg at login and retry."
unset session
listeners=$(ss -H -ltn 'sport = :8788')
[[ -z "$listeners" ]] || die "Port 8788 is busy. Check for another Keel device."

packages=(ffmpeg xdotool x11-utils x11-xserver-utils python3 build-essential)
if ! command -v npm >/dev/null; then
  packages+=(npm)
fi
sudo apt-get update
sudo apt-get install -y "${packages[@]}"

# Keep the tested runtime local to this device. Older Node 24 releases can
# fail during Keel's module loading even when the installation succeeds.
npm install --prefix "$prefix/runtime" --no-audit --no-fund node@24.24.0 npm@11.5.1
export PATH="$prefix/runtime/node_modules/.bin:$PATH"
node_bin=$(node -p 'process.execPath')
npm install --global --prefix "$prefix" --ignore-scripts keel-agent@0.128.0
# Linux needs the native terminal binding. Only run the required build.
(cd "$prefix/lib/node_modules/keel-agent" && npm rebuild node-pty)

# Avoid hanging xdotool when a repeated pointer event doesn't move the cursor.
python3 - "$prefix/lib/node_modules/keel-agent" <<'PYTHON'
import shutil
import sys
from pathlib import Path

target = Path(sys.argv[1]) / "dist/server/device-center/desktop-linux.js"
source = target.read_text()
old = '"mousemove",\n                    "--sync",\n'
new = '"mousemove",\n'
if old not in source:
    if source.count(new) == 1 and '"--sync"' not in source:
        print(f"Already patched: {target}")
        sys.exit(0)
    sys.exit("Unrecognized desktop backend; refusing to modify it.")
if source.count(old) != 1:
    sys.exit("Ambiguous match; refusing to modify it.")
backup = target.with_suffix(".js.before-mousemove-fix")
if not backup.exists():
    shutil.copy2(target, backup)
target.write_text(source.replace(old, new, 1))
print(f"Patched {target}; original preserved at {backup}")
PYTHON
umask 077
mkdir -p "$state"/{workspace,data} "$(dirname "$unit")"
cat > "$unit" <<UNIT
[Unit]
Description=Keel desktop device
PartOf=graphical-session.target

[Service]
Type=simple
Environment="PATH=$(dirname "$node_bin"):$prefix/bin:/usr/local/bin:/usr/bin:/bin"
ExecStartPre=/bin/sh -c 'test -n "\$DISPLAY" && test -r "\$XAUTHORITY"'
ExecStart="$node_bin" "$prefix/bin/keel" --no-browser --host 127.0.0.1 --port 8788 --cwd "$state/workspace" --data-dir "$state/data"
Restart=on-failure
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=graphical-session.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now keel-desktop.service
for attempt in {1..45}; do
  if systemctl --user is-active --quiet keel-desktop && node -e 'fetch("http://127.0.0.1:8788", {signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'; then
    echo "Open http://127.0.0.1:8788 on this desktop and connect your existing Hub."
    exit 0
  fi
  sleep 1
done
die "Check journalctl --user -u keel-desktop -n 50"
