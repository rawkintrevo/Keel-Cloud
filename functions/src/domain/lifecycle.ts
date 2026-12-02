import type {DesiredState, ObservedState, ReadinessState} from "@keel-cloud/contracts";
import {AppError} from "./errors.js";

export function mapProviderState(status: string): ObservedState {
  switch (status) {
  case "PROVISIONING": return "provisioning";
  case "STAGING": return "staging";
  case "RUNNING": return "running";
  case "STOPPING": return "stopping";
  case "TERMINATED": return "stopped";
  case "SUSPENDING": return "stopping";
  case "SUSPENDED": return "stopped";
  case "MISSING": return "missing";
  default: return "unknown";
  }
}

export function readinessForObservation(observedState: ObservedState, ready: boolean): ReadinessState {
  if (ready) return "ready";
  if (observedState === "running") return "unhealthy";
  if (observedState === "provisioning" || observedState === "staging") return "booting";
  if (observedState === "stopped" || observedState === "stopping") return "offline";
  if (observedState === "missing" || observedState === "error") return "offline";
  return "unknown";
}

export function validateDesiredTransition(
  desiredState: DesiredState,
  action: "start" | "stop",
  activeOperationId?: string,
): void {
  if (activeOperationId) {
    throw new AppError("operation-in-flight", "Another lifecycle operation is already in progress.");
  }
  if (action === "start" && desiredState === "running") {
    throw new AppError("already-running", "This Hub is already requested to stay running.");
  }
  if (action === "stop" && desiredState === "stopped") {
    throw new AppError("already-stopped", "This Hub is already requested to stay stopped.");
  }
}

export function canonicalHttpsUrl(hostname: string): string {
  return `https://${hostname}`;
}
