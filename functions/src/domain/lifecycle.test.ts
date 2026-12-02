import {describe, expect, it} from "vitest";
import {mapProviderState, readinessForObservation, validateDesiredTransition} from "./lifecycle.js";
import {AppError} from "./errors.js";

describe("lifecycle mapping", () => {
  it("maps Compute terminal states without treating them as deletion", () => {
    expect(mapProviderState("TERMINATED")).toBe("stopped");
    expect(mapProviderState("RUNNING")).toBe("running");
    expect(mapProviderState("DOES_NOT_EXIST")).toBe("unknown");
  });

  it("keeps VM state separate from Hub readiness", () => {
    expect(readinessForObservation("running", false)).toBe("unhealthy");
    expect(readinessForObservation("running", true)).toBe("ready");
    expect(readinessForObservation("stopped", false)).toBe("offline");
  });

  it("rejects concurrent lifecycle commands", () => {
    expect(() => validateDesiredTransition("stopped", "start", "operation-1")).toThrowError(AppError);
    expect(() => validateDesiredTransition("running", "start")).toThrowError("already requested");
    expect(() => validateDesiredTransition("stopped", "stop")).toThrowError("already requested");
  });
});
