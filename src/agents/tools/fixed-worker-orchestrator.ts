import crypto from "node:crypto";
import fs from "node:fs";
import { callGateway } from "../../gateway/call.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { AGENT_LANE_NESTED } from "../lanes.js";
import { callGatewayTool, type GatewayCallOptions } from "./gateway.js";
import {
  extractAssistantText,
  stripToolMessages,
  type SessionListRow,
} from "./sessions-helpers.js";

export const FIXED_WORKER_AGENT_IDS = ["research", "analyst", "writer"] as const;

export type FixedWorkerAgentId = (typeof FIXED_WORKER_AGENT_IDS)[number];

export type FixedWorkerStatus = "absent" | "bootstrapping" | "ready" | "error";

export type FixedWorkerDispatchStatus = "accepted" | "ok" | "timeout" | "error";
export type FixedWorkerCompletionStatus =
  | "completed"
  | "completed_after_timeout"
  | "in_progress"
  | "failed";

export function isFixedWorker(agentId: string): agentId is FixedWorkerAgentId {
  return FIXED_WORKER_AGENT_IDS.includes(agentId as FixedWorkerAgentId);
}

export function resolveSessionKey(agentId: FixedWorkerAgentId): string {
  return `agent:${agentId}:main`;
}

function normalizeDispatchStatus(raw: unknown): FixedWorkerDispatchStatus {
  if (raw === "accepted" || raw === "ok" || raw === "timeout" || raw === "error") {
    return raw;
  }
  return "accepted";
}

function normalizeDoneToken(doneToken?: string): string | undefined {
  const trimmed = doneToken?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeRequiredPaths(requiredPaths?: string[]): string[] | undefined {
  if (!Array.isArray(requiredPaths)) {
    return undefined;
  }
  const normalized = [...new Set(requiredPaths.map((value) => value.trim()).filter(Boolean))];
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeIdempotencyKey(idempotencyKey?: string): string | undefined {
  const trimmed = idempotencyKey?.trim();
  return trimmed ? trimmed : undefined;
}

export async function status(
  agentId: FixedWorkerAgentId,
  gatewayOpts: GatewayCallOptions = {},
): Promise<{
  agentId: FixedWorkerAgentId;
  sessionKey: string;
  status: FixedWorkerStatus;
  exists: boolean;
  error?: string;
}> {
  const sessionKey = resolveSessionKey(agentId);
  try {
    const list = await callGatewayTool<{ sessions?: Array<SessionListRow> }>(
      "sessions.list",
      gatewayOpts,
      {
        limit: 200,
        includeGlobal: true,
        includeUnknown: true,
      },
    );
    const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
    const exists = sessions.some((entry) => entry?.key === sessionKey);
    return {
      agentId,
      sessionKey,
      status: exists ? "ready" : "absent",
      exists,
    };
  } catch (err) {
    return {
      agentId,
      sessionKey,
      status: "error",
      exists: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function bootstrap(
  agentId: FixedWorkerAgentId,
  gatewayOpts: GatewayCallOptions = {},
): Promise<{
  agentId: FixedWorkerAgentId;
  sessionKey: string;
  bootstrapped: true;
  runId?: string;
}> {
  const sessionKey = resolveSessionKey(agentId);
  const result = await callGatewayTool<{ runId?: string }>("agent", gatewayOpts, {
    message: "WORKER_BOOTSTRAP",
    sessionKey,
    deliver: false,
    timeout: 0,
    idempotencyKey: crypto.randomUUID(),
  });
  const runId = typeof result?.runId === "string" && result.runId.trim() ? result.runId : undefined;
  if (runId) {
    await callGatewayTool(
      "agent.wait",
      {
        ...gatewayOpts,
        timeoutMs:
          typeof gatewayOpts.timeoutMs === "number" && Number.isFinite(gatewayOpts.timeoutMs)
            ? gatewayOpts.timeoutMs + 2_000
            : 17_000,
      },
      {
        runId,
        timeoutMs:
          typeof gatewayOpts.timeoutMs === "number" && Number.isFinite(gatewayOpts.timeoutMs)
            ? gatewayOpts.timeoutMs
            : 15_000,
      },
    );
  }
  return {
    agentId,
    sessionKey,
    bootstrapped: true,
    runId,
  };
}

export async function ensure(
  agentId: FixedWorkerAgentId,
  gatewayOpts: GatewayCallOptions = {},
): Promise<{
  agentId: FixedWorkerAgentId;
  sessionKey: string;
  status: "ready";
  bootstrapped: boolean;
}> {
  const before = await status(agentId, gatewayOpts);
  if (before.status === "ready") {
    return {
      agentId,
      sessionKey: before.sessionKey,
      status: "ready",
      bootstrapped: false,
    };
  }

  await bootstrap(agentId, gatewayOpts);

  const after = await status(agentId, gatewayOpts);
  if (after.status === "ready") {
    return {
      agentId,
      sessionKey: after.sessionKey,
      status: "ready",
      bootstrapped: true,
    };
  }

  throw new Error(`Fixed worker bootstrap failed: ${agentId} (${after.sessionKey})`);
}

export async function dispatch(
  params: {
    agentId: FixedWorkerAgentId;
    message: string;
    timeoutSeconds?: number;
    idempotencyKey?: string;
    sourceSessionKey?: string;
    sourceChannel?: string;
    sourceTool?: string;
  },
  gatewayOpts: GatewayCallOptions = {},
): Promise<{
  agentId: FixedWorkerAgentId;
  sessionKey: string;
  bootstrapped: boolean;
  runId: string;
  idempotencyKey: string;
  status: FixedWorkerDispatchStatus;
}> {
  const ensured = await ensure(params.agentId, gatewayOpts);
  const idempotencyKey = normalizeIdempotencyKey(params.idempotencyKey) ?? crypto.randomUUID();
  const started = await callGateway<{ runId?: string }>({
    url: gatewayOpts.gatewayUrl,
    token: gatewayOpts.gatewayToken,
    method: "agent",
    params: {
      message: params.message,
      sessionKey: ensured.sessionKey,
      idempotencyKey,
      deliver: false,
      channel: INTERNAL_MESSAGE_CHANNEL,
      lane: AGENT_LANE_NESTED,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: params.sourceSessionKey,
        sourceChannel: params.sourceChannel,
        sourceTool: params.sourceTool ?? "fixed-worker-orchestrator",
      },
    },
    timeoutMs: gatewayOpts.timeoutMs ?? 10_000,
  });
  const runId =
    typeof started?.runId === "string" && started.runId.trim() ? started.runId : idempotencyKey;

  if (typeof params.timeoutSeconds === "number" && Number.isFinite(params.timeoutSeconds)) {
    const timeoutMs = Math.max(0, Math.floor(params.timeoutSeconds * 1000));
    if (timeoutMs > 0) {
      const wait = await callGateway<{ status?: string }>({
        url: gatewayOpts.gatewayUrl,
        token: gatewayOpts.gatewayToken,
        method: "agent.wait",
        params: {
          runId,
          timeoutMs,
        },
        timeoutMs: timeoutMs + 2_000,
      });
      return {
        agentId: params.agentId,
        sessionKey: ensured.sessionKey,
        bootstrapped: ensured.bootstrapped,
        runId,
        idempotencyKey,
        status: normalizeDispatchStatus(wait?.status),
      };
    }
  }

  return {
    agentId: params.agentId,
    sessionKey: ensured.sessionKey,
    bootstrapped: ensured.bootstrapped,
    runId,
    idempotencyKey,
    status: "accepted",
  };
}

function fileExistsNonEmpty(filePath: string): boolean {
  try {
    return fs.statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

async function readLatestAssistantText(
  sessionKey: string,
  gatewayOpts: GatewayCallOptions = {},
): Promise<string | undefined> {
  const history = await callGatewayTool<{ messages?: Array<unknown> }>(
    "chat.history",
    gatewayOpts,
    {
      sessionKey,
      limit: 50,
    },
  );
  const filtered = stripToolMessages(Array.isArray(history?.messages) ? history.messages : []);
  for (let i = filtered.length - 1; i >= 0; i -= 1) {
    const text = extractAssistantText(filtered[i]);
    if (text?.trim()) {
      return text.trim();
    }
  }
  return undefined;
}

export async function reconcileOutcome(
  params: {
    agentId: FixedWorkerAgentId;
    sessionKey?: string;
    runId?: string;
    doneToken?: string;
    requiredPaths?: string[];
  },
  gatewayOpts: GatewayCallOptions = {},
): Promise<{
  agentId: FixedWorkerAgentId;
  sessionKey: string;
  completion: FixedWorkerCompletionStatus;
  latestReply?: string;
  tokenSeen: boolean;
  artifactsReady: boolean;
}> {
  const sessionKey = params.sessionKey ?? resolveSessionKey(params.agentId);
  const doneToken = normalizeDoneToken(params.doneToken);
  const requiredPaths = normalizeRequiredPaths(params.requiredPaths);
  const hasCompletionSignals = Boolean(doneToken) || Boolean(requiredPaths);
  let latestReply: string | undefined;
  try {
    latestReply = await readLatestAssistantText(sessionKey, gatewayOpts);
  } catch {
    latestReply = undefined;
  }
  const tokenSeen = doneToken ? (latestReply ?? "").includes(doneToken) : false;
  const artifactsReady = requiredPaths
    ? requiredPaths.every((filePath) => fileExistsNonEmpty(filePath))
    : false;

  if (!hasCompletionSignals) {
    return {
      agentId: params.agentId,
      sessionKey,
      completion: "failed",
      latestReply,
      tokenSeen,
      artifactsReady,
    };
  }

  if ((doneToken ? tokenSeen : true) && (requiredPaths ? artifactsReady : true)) {
    return {
      agentId: params.agentId,
      sessionKey,
      completion: "completed",
      latestReply,
      tokenSeen,
      artifactsReady,
    };
  }

  return {
    agentId: params.agentId,
    sessionKey,
    completion: "in_progress",
    latestReply,
    tokenSeen,
    artifactsReady,
  };
}

export async function awaitCompletion(
  params: {
    agentId: FixedWorkerAgentId;
    sessionKey?: string;
    runId?: string;
    timeoutSeconds?: number;
    doneToken?: string;
    requiredPaths?: string[];
  },
  gatewayOpts: GatewayCallOptions = {},
): Promise<{
  agentId: FixedWorkerAgentId;
  sessionKey: string;
  dispatchStatus: FixedWorkerDispatchStatus;
  completion: FixedWorkerCompletionStatus;
  latestReply?: string;
  tokenSeen: boolean;
  artifactsReady: boolean;
  waitError?: string;
}> {
  const sessionKey = params.sessionKey ?? resolveSessionKey(params.agentId);
  let dispatchStatus: FixedWorkerDispatchStatus = "accepted";
  let waitError: string | undefined;
  if (
    params.runId &&
    typeof params.timeoutSeconds === "number" &&
    Number.isFinite(params.timeoutSeconds)
  ) {
    const timeoutMs = Math.max(0, Math.floor(params.timeoutSeconds * 1000));
    if (timeoutMs > 0) {
      const wait = await callGatewayTool<{ status?: string; error?: string }>(
        "agent.wait",
        gatewayOpts,
        {
          runId: params.runId,
          timeoutMs,
        },
      );
      dispatchStatus = normalizeDispatchStatus(wait?.status);
      waitError =
        typeof wait?.error === "string" && wait.error.trim() ? wait.error.trim() : undefined;
    }
  }

  const reconciled = await reconcileOutcome(
    {
      agentId: params.agentId,
      sessionKey,
      runId: params.runId,
      doneToken: params.doneToken,
      requiredPaths: params.requiredPaths,
    },
    gatewayOpts,
  );

  let completion: FixedWorkerCompletionStatus;
  if (dispatchStatus === "error") {
    completion = "failed";
  } else if (dispatchStatus === "timeout") {
    completion =
      reconciled.completion === "completed" ? "completed_after_timeout" : reconciled.completion;
  } else if (dispatchStatus === "ok") {
    completion = reconciled.completion === "completed" ? "completed" : "failed";
  } else {
    completion = reconciled.completion;
  }

  return {
    agentId: params.agentId,
    sessionKey,
    dispatchStatus,
    completion,
    latestReply: reconciled.latestReply,
    tokenSeen: reconciled.tokenSeen,
    artifactsReady: reconciled.artifactsReady,
    waitError,
  };
}

export async function listWorkers(gatewayOpts: GatewayCallOptions = {}): Promise<
  Array<{
    agentId: FixedWorkerAgentId;
    sessionKey: string;
    status: FixedWorkerStatus;
    exists: boolean;
  }>
> {
  const rows = [] as Array<{
    agentId: FixedWorkerAgentId;
    sessionKey: string;
    status: FixedWorkerStatus;
    exists: boolean;
  }>;
  for (const agentId of FIXED_WORKER_AGENT_IDS) {
    const s = await status(agentId, gatewayOpts);
    rows.push({
      agentId,
      sessionKey: s.sessionKey,
      status: s.status,
      exists: s.exists,
    });
  }
  return rows;
}
