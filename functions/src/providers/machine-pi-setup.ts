/** Managed package additions are explicit; bump revision only for an intended reinstall. */
export const MACHINE_PI_PACKAGES = [
  {id: "pi-web-access", source: "npm:pi-web-access", revision: 1},
] as const;

export const piRuntimeSetup = `#!/usr/bin/env bash
set -euo pipefail
if [ ! -x "$HOME/.local/bin/pi" ]; then
  # No controlling terminal, even when an operator reruns bootstrap over SSH.
  # pipefail prevents a failed download from looking like a successful empty sh.
  setsid --wait bash --noprofile --norc -c 'set -euo pipefail; curl -fsSL https://pi.dev/install.sh | sh' </dev/null
fi
"$HOME/.local/bin/pi" --version
`;

export function piPackageSetup(): string {
  const entries = MACHINE_PI_PACKAGES.map(({id, source, revision}) => `install_package '${id}' '${source}' '${revision}'`).join("\n");
  return `#!/usr/bin/env bash
set -euo pipefail
umask 077
STATE_DIR="$HOME/.local/state/keel-cloud/pi-packages"
mkdir -p "$STATE_DIR"
install_package() {
  local id="$1" source="$2" revision="$3"
  local marker="$STATE_DIR/$id.$revision"
  if [ -f "$marker" ]; then return; fi
  # Use Pi's own settings merge instead of replacing settings.json.
  "$HOME/.local/bin/pi" install "$source"
  touch "$marker"
}
${entries}
`;
}

/** Embed source scripts so the Firebase bundle and rendered guest script are self-contained. */
export function machinePiSetupScript(): string {
  return `install -d -m 0755 /usr/local/lib/keel-cloud
cat >/usr/local/lib/keel-cloud/pi-runtime.sh <<'KEEL_PI_RUNTIME'
${piRuntimeSetup}KEEL_PI_RUNTIME
cat >/usr/local/lib/keel-cloud/pi-packages.sh <<'KEEL_PI_PACKAGES'
${piPackageSetup()}KEEL_PI_PACKAGES
chmod 0755 /usr/local/lib/keel-cloud/pi-runtime.sh /usr/local/lib/keel-cloud/pi-packages.sh
run_keel_setup /usr/local/lib/keel-cloud/pi-runtime.sh
run_keel_setup /usr/local/lib/keel-cloud/pi-packages.sh
`;
}
