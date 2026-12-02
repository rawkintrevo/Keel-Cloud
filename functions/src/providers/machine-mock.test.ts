import {describe, expect, it} from "vitest";
import {machinePresets} from "@keel-cloud/contracts";
import {MockMachineProvider} from "./machine-mock.js";
import {machineStartupScript} from "./machine-compute-engine.js";

describe("machine presets", () => {
  it("maps product sizes to fixed GCP machine types", () => {
    expect(machinePresets.small.machineType).toBe("e2-medium");
    expect(machinePresets.medium.machineType).toBe("e2-standard-2");
    expect(machinePresets.large.machineType).toBe("e2-standard-4");
    expect(machinePresets.small.memoryGiB).toBe(4);
    expect(machinePresets.medium.memoryGiB).toBe(8);
    expect(machinePresets.large.memoryGiB).toBe(16);
  });
});

describe("MockMachineProvider", () => {
  const spec = {
    workspaceId: "workspace-machine-test",
    hubId: "hub-machine-test",
    machineId: "machine-machine-test",
    name: "Test worker",
    presetId: "small" as const,
    machineType: "e2-medium" as const,
    projectId: "demo",
    zone: "us-central1-a",
    region: "us-central1",
    image: "test-image",
    network: "default",
    hubUrl: "https://hub.example.test",
    keelRelease: "0.128.0",
  };

  it("provisions stopped, then starts and stops without losing identity", async () => {
    const provider = new MockMachineProvider();
    const provisioned = await provider.provision(spec, "request-machine-1");
    expect((await provider.observe(provisioned.resource)).observedState).toBe("stopped");
    await provider.start(provisioned.resource, "request-machine-2");
    expect((await provider.observe(provisioned.resource)).observedState).toBe("running");
    await provider.stop(provisioned.resource, "request-machine-3");
    const observation = await provider.observe(provisioned.resource);
    expect(observation.observedState).toBe("stopped");
    expect(observation.instanceNumericId).toBe(provisioned.resource.instanceNumericId);
  });
});

describe("machine startup", () => {
  it("fails closed on a missing persistent disk and keeps the UI loopback-only", () => {
    const script = machineStartupScript({
      workspaceId: "workspace-machine-test", hubId: "hub-machine-test", machineId: "machine-machine-test", name: "Test worker",
      presetId: "small", machineType: "e2-medium", projectId: "demo", zone: "us-central1-a", region: "us-central1",
      image: "test-image", network: "default", hubUrl: "https://hub.example.test", keelRelease: "0.128.0",
    }, "data-disk");
    expect(script).toContain("persistent machine disk is missing; refusing to start");
    expect(script).toContain("--host 127.0.0.1 --port 8787");
    expect(script).toContain("RequiresMountsFor=/var/lib/keel-machine");
  });
});
