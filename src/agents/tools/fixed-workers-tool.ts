import { Type } from "@sinclair/typebox";
import { stringEnum } from "../schema/typebox.js";
import type { AnyAgentTool } from "./common.js";
import { ToolInputError, jsonResult, readStringArrayParam, readStringParam } from "./common.js";
import {
  awaitCompletion,
  dispatch,
  ensure,
  isFixedWorker,
  listWorkers,
  reconcileOutcome,
  resolveSessionKey,
  status,
  type FixedWorkerAgentId,
} from "./fixed-worker-orchestrator.js";
import { readGatewayCallOptions } from "./gateway.js";

const FIXED_WORKER_ACTIONS = [
  "ensure",
  "dispatch",
  "status",
  "list",
  "reconcile",
  "await_completion",
] as const;

const FixedWorkersToolSchema = Type.Object({
  action: stringEnum(FIXED_WORKER_ACTIONS),
  agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  message: Type.Optional(Type.String()),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 0 })),
  idempotencyKey: Type.Optional(Type.String({ minLength: 1 })),
  sessionKey: Type.Optional(Type.String({ minLength: 1 })),
  runId: Type.Optional(Type.String({ minLength: 1 })),
  doneToken: Type.Optional(Type.String({ minLength: 1 })),
  requiredPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  gatewayUrl: Type.Optional(Type.String()),
  gatewayToken: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Number()),
});

function readFixedWorkerAgentId(params: Record<string, unknown>): FixedWorkerAgentId {
  const agentId = readStringParam(params, "agentId", { required: true }).trim();
  if (!isFixedWorker(agentId)) {
    throw new Error(`Unsupported fixed worker agentId: ${agentId}`);
  }
  return agentId;
}

function readCompletionCriteria(params: Record<string, unknown>): {
  sessionKey?: string;
  runId?: string;
  doneToken?: string;
  requiredPaths?: string[];
} {
  const sessionKey = readStringParam(params, "sessionKey");
  const runId = readStringParam(params, "runId");
  const doneToken = readStringParam(params, "doneToken");
  const requiredPaths = readStringArrayParam(params, "requiredPaths");
  if (!doneToken && !requiredPaths) {
    throw new ToolInputError("doneToken or requiredPaths required");
  }
  return { sessionKey, runId, doneToken, requiredPaths };
}

function jsonCompletionResult(params: {
  ok: true;
  agentId: FixedWorkerAgentId;
  sessionKey: string;
  completion: string;
  dispatchStatus?: string;
  doneToken?: string;
  requiredPaths?: string[];
  latestReply?: string;
  tokenSeen: boolean;
  artifactsReady: boolean;
  waitError?: string;
  runId?: string;
}) {
  return jsonResult({
    ok: params.ok,
    agentId: params.agentId,
    canonicalSessionKey: resolveSessionKey(params.agentId),
    sessionKey: params.sessionKey,
    ...(params.runId ? { runId: params.runId } : {}),
    status: params.completion,
    completion: params.completion,
    ...(params.dispatchStatus ? { dispatchStatus: params.dispatchStatus } : {}),
    timedOut: params.dispatchStatus === "timeout",
    ...(params.waitError ? { error: params.waitError } : {}),
    doneTokenSeen: params.tokenSeen,
    artifacts: {
      requiredPaths: params.requiredPaths ?? [],
      ready: params.artifactsReady,
    },
    ...(params.doneToken ? { doneToken: params.doneToken } : {}),
    ...(params.latestReply ? { latestAssistantMessage: params.latestReply } : {}),
  });
}

export function createFixedWorkersTool(): AnyAgentTool {
  return {
    label: "Fixed Workers",
    name: "fixed_workers",

    description:
      "Ensure, inspect, dispatch, and reconcile fixed workers (research/analyst/writer) through the fixed worker orchestrator.",
    parameters: FixedWorkersToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const gatewayOpts = readGatewayCallOptions(params);

      if (action === "list") {
        const workers = await listWorkers(gatewayOpts);
        return jsonResult({ ok: true, workers });
      }

      if (action === "status") {
        const agentId = readFixedWorkerAgentId(params);
        const result = await status(agentId, gatewayOpts);
        return jsonResult({ ok: true, ...result });
      }

      if (action === "ensure") {
        const agentId = readFixedWorkerAgentId(params);
        const result = await ensure(agentId, gatewayOpts);
        return jsonResult({ ok: true, ...result });
      }

      if (action === "dispatch") {
        const agentId = readFixedWorkerAgentId(params);
        const message = readStringParam(params, "message", { required: true });
        const idempotencyKey = readStringParam(params, "idempotencyKey");
        const timeoutSeconds =
          typeof params.timeoutSeconds === "number" && Number.isFinite(params.timeoutSeconds)
            ? params.timeoutSeconds
            : undefined;
        const result = await dispatch(
          {
            agentId,
            message,
            timeoutSeconds,
            idempotencyKey,
            sourceTool: "fixed_workers",
          },
          gatewayOpts,
        );
        return jsonResult({
          ok: true,
          canonicalSessionKey: resolveSessionKey(agentId),
          ...result,
        });
      }

      if (action === "reconcile") {
        const agentId = readFixedWorkerAgentId(params);
        const criteria = readCompletionCriteria(params);
        const result = await reconcileOutcome(
          {
            agentId,
            sessionKey: criteria.sessionKey,
            runId: criteria.runId,
            doneToken: criteria.doneToken,
            requiredPaths: criteria.requiredPaths,
          },
          gatewayOpts,
        );
        return jsonCompletionResult({
          ok: true,
          agentId,
          sessionKey: result.sessionKey,
          runId: criteria.runId,
          completion: result.completion,
          doneToken: criteria.doneToken,
          requiredPaths: criteria.requiredPaths,
          latestReply: result.latestReply,
          tokenSeen: result.tokenSeen,
          artifactsReady: result.artifactsReady,
        });
      }

      if (action === "await_completion") {
        const agentId = readFixedWorkerAgentId(params);
        const timeoutSeconds =
          typeof params.timeoutSeconds === "number" && Number.isFinite(params.timeoutSeconds)
            ? params.timeoutSeconds
            : undefined;
        const criteria = readCompletionCriteria(params);
        const result = await awaitCompletion(
          {
            agentId,
            sessionKey: criteria.sessionKey,
            runId: criteria.runId,
            timeoutSeconds,
            doneToken: criteria.doneToken,
            requiredPaths: criteria.requiredPaths,
          },
          gatewayOpts,
        );
        return jsonCompletionResult({
          ok: true,
          agentId,
          sessionKey: result.sessionKey,
          runId: criteria.runId,
          completion: result.completion,
          dispatchStatus: result.dispatchStatus,
          doneToken: criteria.doneToken,
          requiredPaths: criteria.requiredPaths,
          latestReply: result.latestReply,
          tokenSeen: result.tokenSeen,
          artifactsReady: result.artifactsReady,
          waitError: result.waitError,
        });
      }

      throw new Error(`Unknown fixed_workers action: ${action}`);
    },
  };
}
