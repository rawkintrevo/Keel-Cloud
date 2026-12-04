import {mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {describe, expect, it} from "vitest";
import {machineStartupScript} from "./machine-startup.js";

const script = machineStartupScript({keelRelease: "0.128.0"});

// Execute the actual disk-selection section without touching the host filesystem.
function runDiskSetup(mode?: string) {
  const env = {...process.env};
  delete env.KEEL_DISK_MODE;
  if (mode !== undefined) env.KEEL_DISK_MODE = mode;
  const stubs = `
id() { return 0; }
install() { echo install; }
sleep() { return 0; }
blkid() { echo unexpected-blkid; exit 99; }
mkfs.ext4() { echo unexpected-format; exit 99; }
mount() { echo unexpected-mount; exit 99; }
`;
  return spawnSync("bash", ["-c", stubs + script.slice(0, script.indexOf("# Keep the home"))], {env, encoding: "utf8"});
}

describe("shared machine bootstrap", () => {
  it("generates valid bash", () => {
    expect(spawnSync("bash", ["-n"], {input: script}).status).toBe(0);
  });

  it("uses the local filesystem without probing, formatting or mounting disks", () => {
    const result = runDiskSetup("local");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("install");
  });

  it.each([undefined, "gcp"])("fails closed when the GCP disk is absent (mode %s)", (mode) => {
    const result = runDiskSetup(mode);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("persistent machine disk is missing; refusing to start");
    expect(result.stdout).not.toContain("unexpected-");
  });

  it("rejects unknown disk modes before filesystem changes", () => {
    const result = runDiskSetup("typo");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid KEEL_DISK_MODE");
    expect(result.stdout).toBe("");
  });

  it("sets up a persistent Bash home and preserves profiles when rerun", () => {
    const root = mkdtempSync(join(tmpdir(), "keel-home-test-"));
    try {
      mkdirSync(join(root, "data"));
      writeFileSync(join(root, "data/.profile"), "export CUSTOM_SETTING=preserved\n");
      writeFileSync(join(root, "fstab"), "");
      const homeSetup = script.slice(script.indexOf("# Keep the home"), script.indexOf("# Runtime setup"))
        .replaceAll("/home/keel", join(root, "home"))
        .replaceAll("/var/lib/keel-machine", join(root, "data"))
        .replaceAll("/etc/fstab", join(root, "fstab"));
      // Simulate the privileged bind mount with a symlink; use the real file
      // operations for profile seeding, collision detection, and fstab updates.
      const stubs = `
set -euo pipefail
DATA_DIR="${root}/data"
id() { return "$ACCOUNT_EXISTS"; }
useradd() { echo "useradd $*"; }
usermod() { echo "usermod $*"; }
chown() { :; }
mountpoint() { test -L "$2"; }
mount() { rmdir "$3"; ln -s "$2" "$3"; }
stat() { command stat -L "$@"; }
install() {
  local args=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -o|-g) shift 2 ;;
      *) args+=("$1"); shift ;;
    esac
  done
  command install "\${args[@]}"
}
`;
      for (const accountExists of ["1", "0"]) {
        const result = spawnSync("bash", ["-c", stubs + homeSetup], {
          env: {...process.env, ACCOUNT_EXISTS: accountExists}, encoding: "utf8",
        });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(accountExists === "1" ? "useradd --home-dir" : "usermod --home");
        expect(result.stdout).toContain("--shell /bin/bash");
        expect(readFileSync(join(root, "home/.profile"), "utf8")).toBe("export CUSTOM_SETTING=preserved\n");
        expect(readFileSync(join(root, "home/.bashrc"), "utf8")).not.toBe("");
      }
      expect(readFileSync(join(root, "fstab"), "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it("rejects shell metacharacters in generated configuration", () => {
    expect(() => machineStartupScript({keelRelease: "$(id)"})).toThrow("Invalid Keel release");
    expect(() => machineStartupScript({keelRelease: "0.128.0"}, "$(id)")).toThrow("Invalid data disk name");
  });
});
