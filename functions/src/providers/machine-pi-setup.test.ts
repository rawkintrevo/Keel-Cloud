import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {piRuntimeSetup, piPackageSetup} from "./machine-pi-setup.js";
import {initialConfigurationSetup} from "./machine-initial-configuration.js";
import {machineStartupScript} from "./machine-startup.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true});
});
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "keel-pi-setup-"));
  roots.push(home);
  mkdirSync(join(home, ".local/bin"), {recursive: true});
  mkdirSync(join(home, "tools"));
  const pi = join(home, ".local/bin/pi");
  writeFileSync(pi, `#!/usr/bin/env bash
set -eu
echo "$*" >> "$HOME/events"
if [ "$1" = install ] && [ "\${FAIL_PACKAGE:-}" = yes ]; then exit 42; fi
`, {mode: 0o755});
  const run = (script: string, extra: Record<string, string> = {}, args: string[] = []) => spawnSync("bash", ["-c", script, "setup", ...args], {
    env: {...process.env, HOME: home, PATH: `${home}/tools:${process.env.PATH}`, ...extra}, encoding: "utf8",
  });
  return {home, pi, run};
}

describe("Pi bootstrap lifecycle", () => {
  it("does not reinstall an existing Pi, and verifies it before proceeding", () => {
    const {home, run} = fixture();
    expect(run(piRuntimeSetup).status).toBe(0);
    expect(readFileSync(join(home, "events"), "utf8")).toBe("--version\n");
  });

  it("propagates an installer download failure instead of running an empty successful shell", () => {
    const {home, pi, run} = fixture();
    rmSync(pi);
    writeFileSync(join(home, "tools/curl"), "#!/bin/sh\nexit 22\n", {mode: 0o755});
    expect(run(piRuntimeSetup).status).toBe(22);
    expect(existsSync(pi)).toBe(false);
  });

  it("installs the confirmed package once and does not replace settings or credentials on rerun", () => {
    const {home, run} = fixture();
    mkdirSync(join(home, ".pi/agent"), {recursive: true});
    writeFileSync(join(home, ".pi/agent/settings.json"), "{\"custom\":\"keep\"}");
    writeFileSync(join(home, ".pi/agent/auth.json"), "guest-private-fixture");
    expect(run(piPackageSetup()).status).toBe(0);
    expect(run(piPackageSetup()).status).toBe(0);
    expect(readFileSync(join(home, "events"), "utf8")).toBe("install npm:pi-web-access\n");
    expect(readFileSync(join(home, ".pi/agent/settings.json"), "utf8")).toBe("{\"custom\":\"keep\"}");
    expect(readFileSync(join(home, ".pi/agent/auth.json"), "utf8")).toBe("guest-private-fixture");
  });

  it("does not record a failed package install as completed and retries it", () => {
    const {home, run} = fixture();
    expect(run(piPackageSetup(), {FAIL_PACKAGE: "yes"}).status).toBe(42);
    expect(existsSync(join(home, ".local/state/keel-cloud/pi-packages/pi-web-access.1"))).toBe(false);
    expect(run(piPackageSetup()).status).toBe(0);
    expect(readFileSync(join(home, "events"), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("preserves and runs an initial hook once; updates are explicit and failures retry", () => {
    const {home, run} = fixture();
    mkdirSync(join(home, ".config/keel-cloud"), {recursive: true});
    const hook = join(home, ".config/keel-cloud/initial-config.sh");
    const content = "#!/bin/bash\n[ \"${FAIL_CONFIG:-}\" != yes ] || exit 43\necho configured >> \"$HOME/config-events\"\n";
    writeFileSync(hook, content);
    expect(run(initialConfigurationSetup, {FAIL_CONFIG: "yes"}).status).toBe(43);
    expect(existsSync(join(home, ".local/state/keel-cloud/initial-config-v1.done"))).toBe(false);
    expect(run(initialConfigurationSetup).status).toBe(0);
    expect(run(initialConfigurationSetup).status).toBe(0);
    expect(readFileSync(join(home, "config-events"), "utf8")).toBe("configured\n");
    expect(run(initialConfigurationSetup, {}, ["--update"]).status).toBe(0);
    expect(readFileSync(join(home, "config-events"), "utf8")).toBe("configured\nconfigured\n");
    expect(readFileSync(hook, "utf8")).toBe(content);
  });

  it.each(["package", "configuration"])("never starts the service after a %s failure", (failure) => {
    const {home, pi} = fixture();
    const tools = join(home, "tools");
    mkdirSync(join(home, "systemd"));
    mkdirSync(join(home, ".config/keel-cloud"), {recursive: true});
    writeFileSync(pi, `#!/bin/bash
set -eu
if [ "$1" = install ]; then exit ${failure === "package" ? 42 : 0}; fi
`, {mode: 0o755});
    writeFileSync(join(home, ".config/keel-cloud/initial-config.sh"), "exit 43\n");
    writeFileSync(join(tools, "keel"), "#!/bin/sh\nexit 0\n", {mode: 0o755});
    const full = machineStartupScript({keelRelease: "0.128.0"});
    const setup = full.slice(full.indexOf("# Runtime setup"))
      .replaceAll("/home/keel", home)
      .replaceAll("/usr/local/lib/keel-cloud", join(home, "lib"))
      .replaceAll("/etc/systemd/system", join(home, "systemd"))
      .replaceAll("/usr/local/bin/keel-cloud-app", join(tools, "keel-cloud-app"))
      .replaceAll(`PATH=${home}/.local/bin:`, `PATH=${home}/.local/bin:${process.env.PATH}:`);
    const stubs = `set -euo pipefail
systemctl() { echo "$*" >> "${home}/systemctl-events"; }
apt-get() { :; }
npm() { if [ "$1" = root ]; then echo "${home}/global"; fi; }
runuser() { shift 3; "$@"; }
`;
    const result = spawnSync("bash", ["-c", stubs + setup], {
      env: {...process.env, PATH: `${tools}:${process.env.PATH}`}, encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(failure === "package" ? 42 : 43);
    const events = readFileSync(join(home, "systemctl-events"), "utf8");
    expect(events).toContain("disable --now keel-cloud-machine.service");
    expect(events).not.toContain("enable --now");
  });

  it("generates valid scripts and keeps setup outside disk-mode branches, before service start", () => {
    for (const script of [piRuntimeSetup, piPackageSetup(), initialConfigurationSetup]) {
      expect(spawnSync("bash", ["-n"], {input: script}).status).toBe(0);
    }
    const script = machineStartupScript({keelRelease: "0.128.0"});
    expect(script.indexOf("# Keep the home")).toBeLessThan(script.indexOf("run_keel_setup()"));
    const runtime = script.indexOf("run_keel_setup /usr/local/lib/keel-cloud/pi-runtime.sh");
    const packages = script.indexOf("run_keel_setup /usr/local/lib/keel-cloud/pi-packages.sh");
    const config = script.indexOf("run_keel_setup /usr/local/lib/keel-cloud/initial-configuration.sh");
    const start = script.indexOf("systemctl enable --now keel-cloud-machine.service");
    expect(runtime).toBeLessThan(packages);
    expect(packages).toBeLessThan(config);
    expect(config).toBeLessThan(start);
    expect(script).toContain("runuser -u keel -- env -i HOME=/home/keel");
    expect(script).toContain("Environment=PATH=/home/keel/.local/bin:");
    expect(script).toContain("EnvironmentFile=-/home/keel/.config/keel-cloud/service.env");
    expect(script).toContain("systemctl disable --now keel-cloud-machine.service");
  });
});
