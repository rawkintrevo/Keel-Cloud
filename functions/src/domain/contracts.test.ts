import {describe, expect, it} from "vitest";
import {commandRefSchema, createMachineSchema, hostnameSchema, setHubDomainSchema, stopHubSchema, stopMachineSchema} from "@keel-cloud/contracts";

describe("network contracts", () => {
  it("rejects unsafe or underspecified command IDs", () => {
    expect(commandRefSchema.safeParse({workspaceId: "a", hubId: "b", requestId: "short"}).success).toBe(false);
    expect(commandRefSchema.safeParse({workspaceId: "workspace-1", hubId: "hub-1", requestId: "request-123"}).success).toBe(true);
  });

  it("requires disruption acknowledgement for stop", () => {
    const valid = {workspaceId: "workspace-1", hubId: "hub-1", requestId: "request-123"};
    expect(stopHubSchema.safeParse(valid).success).toBe(false);
    expect(stopHubSchema.safeParse({...valid, acknowledgeDisruption: true}).success).toBe(true);
  });

  it("accepts public hostnames and rejects URL/path/IP input", () => {
    expect(hostnameSchema.safeParse("Keel.Mapache.Tools").success).toBe(true);
    expect(hostnameSchema.safeParse("https://keel.mapache.tools/").success).toBe(false);
    expect(hostnameSchema.safeParse("127.0.0.1").success).toBe(false);
    expect(setHubDomainSchema.safeParse({workspaceId: "workspace-1", hubId: "hub-1", hostname: "keel.mapache.tools", requestId: "request-123"}).success).toBe(true);
  });

  it("accepts only the fixed machine presets and requires stop acknowledgement", () => {
    const input = {workspaceId: "workspace-1", hubId: "hub-1", name: "worker one", presetId: "medium", requestId: "request-machine-123"};
    expect(createMachineSchema.safeParse(input).success).toBe(true);
    expect(createMachineSchema.safeParse({...input, presetId: "n2-custom"}).success).toBe(false);
    const command = {workspaceId: "workspace-1", hubId: "hub-1", machineId: "machine-1", requestId: "request-machine-123"};
    expect(stopMachineSchema.safeParse(command).success).toBe(false);
    expect(stopMachineSchema.safeParse({...command, acknowledgeDisruption: true}).success).toBe(true);
  });
});
