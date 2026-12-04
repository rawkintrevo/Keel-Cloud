/** A guest-local, user-owned hook. No credentials belong in rendered startup metadata. */
export const initialConfigurationSetup = `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  ''|--update) ;;
  *) echo 'Usage: initial-configuration.sh [--update]' >&2; exit 1 ;;
esac
umask 077
CONFIG_DIR="$HOME/.config/keel-cloud"
STATE_DIR="$HOME/.local/state/keel-cloud"
mkdir -p "$CONFIG_DIR" "$STATE_DIR"
# Create defaults only when absent, including on repeated bootstrap.
if [ ! -e "$CONFIG_DIR/initial-config.sh" ]; then
  (set -o noclobber; cat >"$CONFIG_DIR/initial-config.sh" <<'HOOK'
#!/usr/bin/env bash
set -euo pipefail
# Initial configuration hook: runs as keel after package setup and before service start.
# Add idempotent, create-if-missing defaults here. Never replace existing user settings.
# Deliver credentials separately inside the guest, not through startup metadata.
HOOK
  )
  chmod 0700 "$CONFIG_DIR/initial-config.sh"
fi
if [ "\${1:-}" = --update ] || [ ! -f "$STATE_DIR/initial-config-v1.done" ]; then
  bash --noprofile --norc "$CONFIG_DIR/initial-config.sh"
  touch "$STATE_DIR/initial-config-v1.done"
fi
`;

export function machineInitialConfigurationScript(): string {
  return `cat >/usr/local/lib/keel-cloud/initial-configuration.sh <<'KEEL_INITIAL_CONFIGURATION'
${initialConfigurationSetup}KEEL_INITIAL_CONFIGURATION
chmod 0755 /usr/local/lib/keel-cloud/initial-configuration.sh
run_keel_setup /usr/local/lib/keel-cloud/initial-configuration.sh
`;
}
