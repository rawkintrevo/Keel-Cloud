#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 VM_NAME"
  echo "Creates a Keel Ubuntu 24.04 VM with 2 CPUs, 4 GiB RAM, and a 30 GiB disk."
  echo "Run as your normal user; sudo is used for host setup."
  echo "Optional: SSH_PUBLIC_KEY=/path/to/key.pub (default: ~/.ssh/id_ed25519.pub)"
}

if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  usage
  exit 0
fi
if [[ $# != 1 ]]; then
  usage >&2
  exit 1
fi
VM_NAME=$1
if [[ ! $VM_NAME =~ ^[a-z][a-z0-9-]{0,61}[a-z0-9]$ && ! $VM_NAME =~ ^[a-z]$ ]]; then
  echo "VM_NAME must be 1–63 lowercase letters, digits, or hyphens, start with a letter, and end with a letter or digit." >&2
  exit 1
fi
if [[ $EUID == 0 ]]; then
  echo "Run this script as your normal user, without sudo, so it uses your SSH key." >&2
  exit 1
fi

SSH_PUBLIC_KEY=${SSH_PUBLIC_KEY:-$HOME/.ssh/id_ed25519.pub}
if [[ ! -r $SSH_PUBLIC_KEY ]]; then
  echo "SSH public key not found: $SSH_PUBLIC_KEY. Create one with ssh-keygen -t ed25519, or set SSH_PUBLIC_KEY." >&2
  exit 1
fi
ssh-keygen -l -f "$SSH_PUBLIC_KEY" >/dev/null
# Discard the optional key comment so it cannot alter the cloud-init YAML.
read -r KEY_TYPE KEY_DATA _ < "$SSH_PUBLIC_KEY"
if [[ ! $KEY_TYPE =~ ^[a-zA-Z0-9@._+-]+$ || ! $KEY_DATA =~ ^[a-zA-Z0-9+/=]+$ ]]; then
  echo "Expected a plain OpenSSH public key." >&2
  exit 1
fi

sudo -v
if ! command -v virt-install >/dev/null || ! command -v curl >/dev/null || ! command -v cloud-localds >/dev/null || ! command -v qemu-img >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y virtinst curl cloud-image-utils qemu-utils
fi

VIRSH=(virsh --connect qemu:///system)
# Check connectivity separately: a connection failure is not an absent VM.
"${VIRSH[@]}" list --all >/dev/null
if "${VIRSH[@]}" dominfo "$VM_NAME" >/dev/null 2>&1; then
  echo "VM already exists: $VM_NAME. Start it with: virsh -c qemu:///system start $VM_NAME" >&2
  exit 1
fi
if ! "${VIRSH[@]}" net-list --name | grep -Fxq default; then
  echo "The libvirt default network must be active before running this script." >&2
  exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
VM_DIR="/var/lib/libvirt/images/$VM_NAME"
TEMP_DIR=$(mktemp -d)
trap 'rm -rf -- "$TEMP_DIR"' EXIT
# Build from current sources so the guest never receives a stale bootstrap.
# Fail before allocating a VM disk if dependencies or compilation are missing.
(cd "$REPO_DIR" && npm run build --workspace @keel-cloud/contracts && npm run build:ts --workspace functions)
node "$REPO_DIR/functions/lib/cli/machine-startup.js" > "$TEMP_DIR/keel-startup.sh"
bash -n "$TEMP_DIR/keel-startup.sh"
BOOTSTRAP_BASE64=$(base64 -w 0 "$TEMP_DIR/keel-startup.sh")
cat > "$TEMP_DIR/user-data" <<EOF
#cloud-config
hostname: $VM_NAME
users:
  - default
ssh_authorized_keys:
  - $KEY_TYPE $KEY_DATA
ssh_pwauth: false
write_files:
  # Local development VMs allow administration from Keel's terminal.
  - path: /etc/sudoers.d/90-keel-local
    owner: root:root
    permissions: '0440'
    content: |
      keel ALL=(ALL:ALL) NOPASSWD: ALL
  - path: /etc/systemd/system/keel-cloud-machine.service.d/local-sudo.conf
    owner: root:root
    permissions: '0644'
    content: |
      [Service]
      NoNewPrivileges=false
  - path: /usr/local/sbin/keel-machine-bootstrap
    owner: root:root
    permissions: '0700'
    encoding: b64
    content: $BOOTSTRAP_BASE64
runcmd:
  - [visudo, -cf, /etc/sudoers.d/90-keel-local]
  - [env, KEEL_DISK_MODE=local, bash, /usr/local/sbin/keel-machine-bootstrap]
EOF
cat > "$TEMP_DIR/meta-data" <<EOF
instance-id: $VM_NAME
local-hostname: $VM_NAME
EOF
cloud-localds "$TEMP_DIR/seed.img" "$TEMP_DIR/user-data" "$TEMP_DIR/meta-data"

# Deliberately fail if the directory exists; never overwrite a previous VM disk.
sudo mkdir -- "$VM_DIR"
trap 'echo "Setup failed. Any VM disk at $VM_DIR has been preserved; inspect it before retrying." >&2' ERR
echo "Downloading Ubuntu 24.04 for $VM_NAME..."
sudo curl --fail --location --retry 3 \
  https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img \
  --output "$VM_DIR/root.qcow2"
sudo qemu-img resize "$VM_DIR/root.qcow2" 30G
sudo install -m 0644 "$TEMP_DIR/seed.img" "$VM_DIR/seed.img"

sudo virt-install \
  --connect qemu:///system \
  --name "$VM_NAME" \
  --memory 4096 \
  --vcpus 2 \
  --import \
  --os-variant generic \
  --disk "path=$VM_DIR/root.qcow2,format=qcow2,bus=virtio" \
  --disk "path=$VM_DIR/seed.img,format=raw,device=cdrom" \
  --network network=default,model=virtio \
  --graphics none \
  --noautoconsole

echo "Waiting up to two minutes for a DHCP address..."
for ((attempt = 0; attempt < 60; attempt++)); do
  VM_IP=$("${VIRSH[@]}" domifaddr "$VM_NAME" --source lease | awk '$3 == "ipv4" {split($4, address, "/"); print address[1]; exit}')
  if [[ -n $VM_IP ]]; then
    echo "VM created. Log in with: ssh ubuntu@$VM_IP"
    echo "Keel is being installed on first boot; an IP address does not mean setup has completed."
    echo "Verify setup: ssh ubuntu@$VM_IP 'sudo cloud-init status --wait && sudo systemctl is-active keel-cloud-machine'"
    echo "Open a Keel login shell: sudo -iu keel (home: /home/keel, shell: Bash)"
    echo "UI tunnel: ssh -N -L 8787:127.0.0.1:8787 ubuntu@$VM_IP"
    echo "If setup fails, inspect /var/log/cloud-init-output.log inside the VM."
    echo "For a custom key, add: -i /path/to/your/private-key"
    exit 0
  fi
  sleep 2
done
echo "VM created, but no IP address is available yet. Check with:"
echo "  virsh -c qemu:///system domifaddr $VM_NAME"
echo "Then log in with: ssh ubuntu@VM_IP"
echo "Keel installs automatically on first boot. After connecting, run:"
echo "  sudo cloud-init status --wait && sudo systemctl is-active keel-cloud-machine"
