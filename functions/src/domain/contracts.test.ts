import {describe, expect, it} from "vitest";
import {commandRefSchema, hostnameSchema, setHubDomainSchema, stopHubSchema} from "@keel-cloud/contracts";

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
});
