import {describe, expect, it} from "vitest";
import {MockComputeProvider} from "./mock.js";

const spec = {
  workspaceId: "workspace-1", hubId: "hub-1", name: "Test Hub", presetId: "e2-small" as const,
  projectId: "demo", zone: "us-central1-a", region: "us-central1", hostname: "hub-1.example.invalid",
  canonicalUrl: "mock://hub-1", image: "test-image", network: "default",
};

describe("mock provider", () => {
  it("preserves a resource identity across stop/start", async () => {
    const provider = new MockComputeProvider();
    const provisioned = await provider.provision(spec, "request-1");
    const firstId = provisioned.resource.instanceNumericId;
    expect((await provider.observe(provisioned.resource)).observedState).toBe("stopped");
    await provider.start(provisioned.resource, "request-2");
    expect((await provider.observe(provisioned.resource)).ready).toBe(true);
    await provider.stop(provisioned.resource, "request-3");
    expect((await provider.observe(provisioned.resource)).observedState).toBe("stopped");
    expect(provisioned.resource.instanceNumericId).toBe(firstId);
  });

  it("reports the terminal provisioning step", async () => {
    const provider = new MockComputeProvider();
    const steps: string[] = [];
    await provider.provision(spec, "request-1", async (progress) => {
      steps.push(progress.step);
    });
    expect(steps).toEqual(["stopped"]);
  });

  it("allows an external console state to be observed", async () => {
    const provider = new MockComputeProvider();
    const provisioned = await provider.provision(spec, "request-1");
    provider.setExternalState(spec.hubId, "RUNNING");
    const observation = await provider.observe(provisioned.resource);
    expect(observation.rawStatus).toBe("RUNNING");
    expect(observation.ready).toBe(true);
  });
});
