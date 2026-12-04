import {machinePiSetupScript} from "./machine-pi-setup.js";
import {machineInitialConfigurationScript} from "./machine-initial-configuration.js";
import {machineGoogleMcpTokenScript} from "./google-mcp-token.js";

/** Shared guest bootstrap for GCP and local Ubuntu VMs. */
export function machineStartupScript<T extends {keelRelease: string}>(spec: T, dataDiskName = "keel-machine-data"): string {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(spec.keelRelease)) throw new Error("Invalid Keel release.");
  if (!/^[a-zA-Z0-9_-]+$/.test(dataDiskName)) throw new Error("Invalid data disk name.");
  const release = JSON.stringify(spec.keelRelease);
  return `#!/usr/bin/env bash
set -euo pipefail
DATA_DIR=/var/lib/keel-machine
KEEL_DISK_MODE="\${KEEL_DISK_MODE:-gcp}"
case "$KEEL_DISK_MODE" in
  gcp|local) ;;
  *) echo "Invalid KEEL_DISK_MODE: expected gcp or local" >&2; exit 1 ;;
esac
install -d "$DATA_DIR"
if [ "$KEEL_DISK_MODE" = gcp ]; then
  DATA_DEVICE=/dev/disk/by-id/google-${dataDiskName}
  for attempt in $(seq 1 60); do [ -b "$DATA_DEVICE" ] && break; sleep 2; done
  if [ ! -b "$DATA_DEVICE" ]; then echo "Keel Cloud: persistent machine disk is missing; refusing to start" >&2; exit 1; fi
  if ! blkid "$DATA_DEVICE" >/dev/null 2>&1; then mkfs.ext4 -F "$DATA_DEVICE"; fi
  DATA_UUID=$(blkid -s UUID -o value "$DATA_DEVICE")
  grep -q " $DATA_DIR ext4 " /etc/fstab || echo "UUID=$DATA_UUID $DATA_DIR ext4 defaults 0 2" >> /etc/fstab
  mountpoint -q "$DATA_DIR" || mount "$DATA_DIR"
fi
# Keep the home on the persistent disk while presenting a conventional login path.
# The bind mount also preserves all paths used by older installations.
install -d /home/keel
if mountpoint -q /home/keel; then
  if [ "$(stat -c '%d:%i' /home/keel)" != "$(stat -c '%d:%i' "$DATA_DIR")" ]; then
    echo "Unexpected mount at /home/keel; refusing to replace it" >&2; exit 1
  fi
else
  if [ -n "$(find /home/keel -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    echo "Nonempty /home/keel; refusing to hide existing files" >&2; exit 1
  fi
  mount --bind "$DATA_DIR" /home/keel
fi
grep -q '^/var/lib/keel-machine /home/keel none bind[, ]' /etc/fstab || echo '/var/lib/keel-machine /home/keel none bind,x-systemd.requires-mounts-for=/var/lib/keel-machine 0 0' >> /etc/fstab
if ! id keel >/dev/null 2>&1; then
  useradd --home-dir /home/keel --shell /bin/bash --no-create-home keel
else
  usermod --home /home/keel --shell /bin/bash keel
fi
chown -R keel:keel "$DATA_DIR"
# Seed login files without overwriting user customizations on subsequent boots.
for rc in .profile .bashrc .bash_logout; do
  if [ ! -e "/home/keel/$rc" ] && [ -f "/etc/skel/$rc" ]; then
    install -o keel -g keel -m 0644 "/etc/skel/$rc" "/home/keel/$rc"
  fi
done
install -d -o keel -g keel /home/keel/.local /home/keel/.local/bin
# Runtime setup: stop/disable an existing service until every required step succeeds.
if systemctl cat keel-cloud-machine.service >/dev/null 2>&1; then
  systemctl disable --now keel-cloud-machine.service
fi
apt-get update
apt-get install -y ca-certificates curl util-linux
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1 || ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
if ! command -v keel >/dev/null 2>&1; then npm install --global --ignore-scripts "keel-agent@${release}"; fi
KEEL_PACKAGE_DIR="$(npm root --global)/keel-agent"
if ! node -e 'require(process.argv[1] + "/node_modules/node-pty")' "$KEEL_PACKAGE_DIR" >/dev/null 2>&1; then
  apt-get update
  apt-get install -y build-essential python3
  npm rebuild --prefix "$KEEL_PACKAGE_DIR" node-pty
fi
# Keep application setup isolated from root's HOME, npm settings and credentials.
run_keel_setup() {
  runuser -u keel -- env -i HOME=/home/keel USER=keel LOGNAME=keel SHELL=/bin/bash \
    NPM_CONFIG_PREFIX=/home/keel/.local \
    PATH=/home/keel/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    bash --noprofile --norc "$@"
}
${machinePiSetupScript()}${machineGoogleMcpTokenScript()}${machineInitialConfigurationScript()}ln -sf "$(command -v keel)" /usr/local/bin/keel-cloud-app
cat >/etc/systemd/system/keel-cloud-machine.service <<'UNIT'
[Unit]
Description=Keel Cloud managed machine
After=network-online.target local-fs.target
Wants=network-online.target
RequiresMountsFor=/var/lib/keel-machine /home/keel

[Service]
Type=simple
User=keel
Group=keel
WorkingDirectory=/home/keel
Environment=HOME=/home/keel
Environment=SHELL=/bin/bash
EnvironmentFile=-/home/keel/.config/keel-cloud/service.env
Environment=PI_WEB_DATA_DIR=/var/lib/keel-machine
Environment=NPM_CONFIG_PREFIX=/home/keel/.local
Environment=PATH=/home/keel/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/usr/local/bin/keel-cloud-app /home/keel --host 127.0.0.1 --port 8787
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now keel-cloud-machine.service
`;
}
