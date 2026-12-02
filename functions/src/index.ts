import {onCall, HttpsError} from "firebase-functions/v2/https";
import {onSchedule} from "firebase-functions/v2/scheduler";
import {onTaskDispatched} from "firebase-functions/tasks";
import {setGlobalOptions} from "firebase-functions/v2/options";
import * as logger from "firebase-functions/logger";
import {
  acceptInvitationSchema,
  cancelInvitationSchema,
  createHubSchema,
  inviteSchema,
  refreshHubSchema,
  revokeMemberSchema,
  setHubDomainSchema,
  verifyHubDomainSchema,
  verifyHubSetupSchema,
  startHubSchema,
  stopHubSchema,
  updateWorkspacePolicySchema,
  workspacePolicySchema,
  createMachineSchema,
  startMachineSchema,
  stopMachineSchema,
  refreshMachineSchema,
} from "@keel-cloud/contracts";
import {requirePrincipal} from "./auth/principal.js";
import {AppError, safeMessage} from "./domain/errors.js";
import {acceptCreateHub, acceptRefresh, acceptStartStop} from "./services/commands.js";
import {acceptSetHubDomain, verifyHubDomain} from "./services/domains.js";
import {verifyHubSetup} from "./services/setup.js";
import {acceptInvitation, cancelInvitation, createInvitation as createInvitationService, revokeMember} from "./services/invitations.js";
import {reconcileDueJobs} from "./services/worker.js";
import {getWorkspacePolicy, updateWorkspacePolicy} from "./services/policy.js";
import {acceptCreateMachine, acceptMachineRefresh, acceptMachineStartStop} from "./services/machine-commands.js";
import {processMachineJob} from "./services/machine-worker.js";

const functionServiceAccount = process.env.KEEL_FUNCTION_SERVICE_ACCOUNT ??
  (process.env.GCLOUD_PROJECT === "keel-mapache-tools-asdf" ? "keel-functions@keel-mapache-tools-asdf.iam.gserviceaccount.com" : undefined);

setGlobalOptions({
  maxInstances: 10,
  region: "us-central1",
  ...(functionServiceAccount ? {serviceAccount: functionServiceAccount} : {}),
});

const callableOptions = {enforceAppCheck: process.env.ENFORCE_APP_CHECK === "true"} as const;

export const startHub = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(startHubSchema, request.data);
    return acceptStartStop(requirePrincipal(request), {...input, action: "start"});
  });
});

export const stopHub = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(stopHubSchema, request.data);
    return acceptStartStop(requirePrincipal(request), {...input, action: "stop"});
  });
});

export const refreshHubStatus = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(refreshHubSchema, request.data);
    return acceptRefresh(requirePrincipal(request), input);
  });
});

export const createHub = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(createHubSchema, request.data);
    return acceptCreateHub(requirePrincipal(request), input);
  });
});

export const setHubDomain = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(setHubDomainSchema, request.data);
    return acceptSetHubDomain(requirePrincipal(request), input);
  });
});

export const verifyHubDomainCall = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(verifyHubDomainSchema, request.data);
    return verifyHubDomain(requirePrincipal(request), input);
  });
});

export const verifyHubSetupCall = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(verifyHubSetupSchema, request.data);
    return verifyHubSetup(requirePrincipal(request), input);
  });
});

export const getWorkspacePolicyCall = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(workspacePolicySchema, request.data);
    return getWorkspacePolicy(requirePrincipal(request), input.workspaceId);
  });
});

export const updateWorkspacePolicyCall = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(updateWorkspacePolicySchema, request.data);
    return updateWorkspacePolicy(requirePrincipal(request), input);
  });
});

export const createInvitation = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(inviteSchema, request.data);
    return createInvitationService(requirePrincipal(request), input);
  });
});

export const acceptInvitationCall = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(acceptInvitationSchema, request.data);
    return acceptInvitation(requirePrincipal(request), input.token);
  });
});

export const revokeWorkspaceMember = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(revokeMemberSchema, request.data);
    return revokeMember(requirePrincipal(request), input);
  });
});

export const cancelInvitationCall = onCall(callableOptions, async (request) => {
  return callSafely(() => {
    const input = parse(cancelInvitationSchema, request.data);
    return cancelInvitation(requirePrincipal(request), input);
  });
});

export const createMachine = onCall(callableOptions, async (request) => {
  return callSafely(() => acceptCreateMachine(requirePrincipal(request), parse(createMachineSchema, request.data)));
});

export const startMachine = onCall(callableOptions, async (request) => {
  return callSafely(() => acceptMachineStartStop(requirePrincipal(request), {...parse(startMachineSchema, request.data), action: "start"}));
});

export const stopMachine = onCall(callableOptions, async (request) => {
  return callSafely(() => acceptMachineStartStop(requirePrincipal(request), {...parse(stopMachineSchema, request.data), action: "stop"}));
});

export const refreshMachineStatus = onCall(callableOptions, async (request) => {
  return callSafely(() => acceptMachineRefresh(requirePrincipal(request), parse(refreshMachineSchema, request.data)));
});

export const processLifecycleTask = onTaskDispatched({
  timeoutSeconds: 540,
  retryConfig: {maxAttempts: 5, maxBackoffSeconds: 300, maxDoublings: 5, maxRetrySeconds: 900},
  rateLimits: {maxConcurrentDispatches: 10},
}, async (request) => {
  const {processOutboxJob} = await import("./services/worker.js");
  await processOutboxJob(request.data.jobId);
});

export const processMachineLifecycleTask = onTaskDispatched({
  timeoutSeconds: 540,
  retryConfig: {maxAttempts: 5, maxBackoffSeconds: 300, maxDoublings: 5, maxRetrySeconds: 900},
  rateLimits: {maxConcurrentDispatches: 10},
}, async (request) => {
  await processMachineJob(request.data.jobId);
});

export const reconcileLifecycle = onSchedule({schedule: "every 1 minutes", timeZone: "Etc/UTC", timeoutSeconds: 540}, async () => {
  const processed = await reconcileDueJobs();
  console.log(JSON.stringify({event: "lifecycle-reconciliation", processed}));
});

function parse<T>(schema: {parse: (value: unknown) => T}, value: unknown): T {
  try {
    return schema.parse(value);
  } catch {
    throw new AppError("invalid-argument", "The request payload is invalid.");
  }
}

async function callSafely<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const safe = safeMessage(error);
    if (error instanceof AppError) throw new HttpsError(mapHttpsCode(safe.code), safe.message);
    logger.error("Callable failed", {code: safe.code});
    throw new HttpsError("internal", safe.message);
  }
}

function mapHttpsCode(code: string): "invalid-argument" | "unauthenticated" | "permission-denied" | "not-found" | "already-exists" | "failed-precondition" | "resource-exhausted" | "internal" {
  switch (code) {
  case "invalid-argument": return "invalid-argument";
  case "unauthenticated": return "unauthenticated";
  case "permission-denied": return "permission-denied";
  case "not-found": return "not-found";
  case "quota-exceeded": return "resource-exhausted";
  case "operation-in-flight": return "failed-precondition";
  case "idempotency-conflict": return "already-exists";
  case "rate-limited": return "resource-exhausted";
  default: return "failed-precondition";
  }
}
