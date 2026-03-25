import {
  awaitCompletion as awaitFixedWorkerCompletion,
  dispatch as dispatchFixedWorker,
  ensure as ensureFixedWorker,
  isFixedWorker,
  listWorkers,
  reconcileOutcome as reconcileFixedWorkerOutcome,
  resolveSessionKey,
  status as statusFixedWorker,
  type FixedWorkerAgentId,
} from "../../agents/tools/fixed-worker-orchestrator.js";
import { logVerbose } from "../../globals.js";
import type { CommandHandler, CommandHandlerResult } from "./commands-types.js";

const HANDLED_PREFIX = "/fixed-workers";
const USAGE = [
  "Usage:",
  "/fixed-workers list",
  "/fixed-workers status <research|analyst|writer>",
  "/fixed-workers ensure <research|analyst|writer>",
  "/fixed-workers dispatch <research|analyst|writer> [idempotencyKey=<key>] <message>",
  "/fixed-workers reconcile <research|analyst|writer> doneToken=<token>|requiredPaths=<path1,path2> [runId=<id>] [sessionKey=<key>]",
  "/fixed-workers await-completion <research|analyst|writer> doneToken=<token>|requiredPaths=<path1,path2> [runId=<id>] [sessionKey=<key>] [timeoutSeconds=<n>]",
].join("\n");

type ParsedCompletionOptions = {
  runId?: string;
  sessionKey?: string;
  doneToken?: string;
  requiredPaths?: string[];
  timeoutSeconds?: number;
};

type ParsedFixedWorkersCommand =
  | { ok: true; action: "list" }
  | { ok: true; action: "status" | "ensure"; agentId: FixedWorkerAgentId }
  | {
      ok: true;
      action: "dispatch";
      agentId: FixedWorkerAgentId;
      message: string;
      idempotencyKey?: string;
    }
  | {
      ok: true;
      action: "reconcile" | "await_completion";
      agentId: FixedWorkerAgentId;
      options: ParsedCompletionOptions;
    }
  | { ok: false; message: string };

function stopWithJson(payload: Record<string, unknown>): CommandHandlerResult {
  return {
    shouldContinue: false,
    reply: { text: JSON.stringify(payload) },
  };
}

function invalidArguments(message: string): CommandHandlerResult {
  return stopWithJson({
    ok: false,
    error: "invalid_arguments",
    message,
    usage: USAGE,
  });
}

function parseAgentId(raw: string): FixedWorkerAgentId | null {
  const trimmed = raw.trim();
  return isFixedWorker(trimmed) ? trimmed : null;
}

function normalizeCompletionAction(raw: string): "reconcile" | "await_completion" | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "reconcile") {
    return "reconcile";
  }
  if (normalized === "await-completion" || normalized === "await_completion") {
    return "await_completion";
  }
  return null;
}

function completionUsage(action: "reconcile" | "await_completion"): string {
  const actionLabel = action === "await_completion" ? "await-completion" : action;
  const timeoutPart = action === "await_completion" ? " [timeoutSeconds=<n>]" : "";
  return [
    `Usage: /fixed-workers ${actionLabel} <research|analyst|writer> doneToken=<token>|requiredPaths=<path1,path2> [runId=<id>] [sessionKey=<key>]${timeoutPart}`,
    "At least one of doneToken= or requiredPaths= is required.",
  ].join(" ");
}

function parseCompletionOptions(
  action: "reconcile" | "await_completion",
  args: string,
): ParsedFixedWorkersCommand {
  const tokens = args.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, message: completionUsage(action) };
  }

  const agentId = parseAgentId(tokens[0] ?? "");
  if (!agentId) {
    return { ok: false, message: `Unsupported fixed worker agentId: ${tokens[0] ?? ""}` };
  }

  const options: ParsedCompletionOptions = {};
  for (const token of tokens.slice(1)) {
    const eqIndex = token.indexOf("=");
    if (eqIndex <= 0 || eqIndex === token.length - 1) {
      return { ok: false, message: completionUsage(action) };
    }
    const rawKey = token.slice(0, eqIndex);
    const rawValue = token.slice(eqIndex + 1).trim();
    if (!rawValue) {
      return { ok: false, message: completionUsage(action) };
    }

    const key = rawKey.replace(/[-_]/g, "").toLowerCase();
    if (key === "runid") {
      options.runId = rawValue;
      continue;
    }
    if (key === "sessionkey") {
      options.sessionKey = rawValue;
      continue;
    }
    if (key === "donetoken") {
      options.doneToken = rawValue;
      continue;
    }
    if (key === "requiredpaths") {
      const requiredPaths = rawValue
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      if (requiredPaths.length === 0) {
        return { ok: false, message: completionUsage(action) };
      }
      options.requiredPaths = requiredPaths;
      continue;
    }
    if (key === "timeoutseconds" && action === "await_completion") {
      const timeoutSeconds = Number.parseFloat(rawValue);
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
        return { ok: false, message: completionUsage(action) };
      }
      options.timeoutSeconds = timeoutSeconds;
      continue;
    }

    return { ok: false, message: completionUsage(action) };
  }

  if (!options.doneToken && !options.requiredPaths) {
    return { ok: false, message: completionUsage(action) };
  }

  return { ok: true, action, agentId, options };
}

function buildCompletionPayload(params: {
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
  return {
    ok: true,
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
  };
}

function parseFixedWorkersCommand(normalized: string): ParsedFixedWorkersCommand {
  const rest = normalized.slice(HANDLED_PREFIX.length).trim();
  if (!rest) {
    return { ok: true, action: "list" };
  }

  const parsed = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  if (!parsed) {
    return { ok: false, message: USAGE };
  }

  const action = parsed[1]?.toLowerCase() ?? "";
  const args = (parsed[2] ?? "").trim();
  const completionAction = normalizeCompletionAction(action);

  if (action === "list") {
    return args
      ? { ok: false, message: "Usage: /fixed-workers list" }
      : { ok: true, action: "list" };
  }

  if (action === "status" || action === "ensure") {
    if (!args || /\s/.test(args)) {
      return {
        ok: false,
        message: `Usage: /fixed-workers ${action} <research|analyst|writer>`,
      };
    }
    const agentId = parseAgentId(args);
    if (!agentId) {
      return { ok: false, message: `Unsupported fixed worker agentId: ${args}` };
    }
    return { ok: true, action, agentId };
  }

  if (action === "dispatch") {
    const dispatchArgs = args.match(/^(\S+)\s+([\s\S]+)$/);
    if (!dispatchArgs) {
      return {
        ok: false,
        message:
          "Usage: /fixed-workers dispatch <research|analyst|writer> [idempotencyKey=<key>] <message>",
      };
    }
    const agentIdRaw = dispatchArgs[1] ?? "";
    const agentId = parseAgentId(agentIdRaw);
    if (!agentId) {
      return { ok: false, message: `Unsupported fixed worker agentId: ${agentIdRaw}` };
    }
    let idempotencyKey: string | undefined;
    let message = dispatchArgs[2]?.trim() ?? "";
    const idempotencyMatch = message.match(/^idempotencykey=(\S+)\s+([\s\S]+)$/i);
    if (idempotencyMatch) {
      idempotencyKey = idempotencyMatch[1]?.trim();
      message = idempotencyMatch[2]?.trim() ?? "";
    }
    if (!message) {
      return {
        ok: false,
        message:
          "Usage: /fixed-workers dispatch <research|analyst|writer> [idempotencyKey=<key>] <message>",
      };
    }
    return { ok: true, action: "dispatch", agentId, message, idempotencyKey };
  }

  if (completionAction) {
    return parseCompletionOptions(completionAction, args);
  }

  return { ok: false, message: USAGE };
}

export const handleFixedWorkersCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }

  const normalized = params.command.commandBodyNormalized;
  if (normalized !== HANDLED_PREFIX && !normalized.startsWith(`${HANDLED_PREFIX} `)) {
    return null;
  }

  if (!params.command.isAuthorizedSender) {
    logVerbose(
      `Ignoring ${HANDLED_PREFIX} from unauthorized sender: ${params.command.senderId || "<unknown>"}`,
    );
    return { shouldContinue: false };
  }

  const parsed = parseFixedWorkersCommand(normalized);
  if (!parsed.ok) {
    return invalidArguments(parsed.message);
  }

  try {
    if (parsed.action === "list") {
      return stopWithJson({ ok: true, workers: await listWorkers() });
    }

    if (parsed.action === "status") {
      return stopWithJson({ ok: true, ...(await statusFixedWorker(parsed.agentId)) });
    }

    if (parsed.action === "ensure") {
      return stopWithJson({ ok: true, ...(await ensureFixedWorker(parsed.agentId)) });
    }

    if (parsed.action === "dispatch") {
      const result = await dispatchFixedWorker(
        {
          agentId: parsed.agentId,
          message: parsed.message,
          idempotencyKey: parsed.idempotencyKey,
          sourceSessionKey: params.sessionKey,
          sourceChannel: params.command.channel,
          sourceTool: "fixed_workers",
        },
        {},
      );
      return stopWithJson({
        ok: true,
        canonicalSessionKey: resolveSessionKey(parsed.agentId),
        ...result,
      });
    }

    if (parsed.action === "reconcile") {
      const result = await reconcileFixedWorkerOutcome({
        agentId: parsed.agentId,
        sessionKey: parsed.options.sessionKey,
        runId: parsed.options.runId,
        doneToken: parsed.options.doneToken,
        requiredPaths: parsed.options.requiredPaths,
      });
      return stopWithJson(
        buildCompletionPayload({
          agentId: parsed.agentId,
          sessionKey: result.sessionKey,
          runId: parsed.options.runId,
          completion: result.completion,
          doneToken: parsed.options.doneToken,
          requiredPaths: parsed.options.requiredPaths,
          latestReply: result.latestReply,
          tokenSeen: result.tokenSeen,
          artifactsReady: result.artifactsReady,
        }),
      );
    }

    if (parsed.action === "await_completion") {
      const result = await awaitFixedWorkerCompletion({
        agentId: parsed.agentId,
        sessionKey: parsed.options.sessionKey,
        runId: parsed.options.runId,
        timeoutSeconds: parsed.options.timeoutSeconds,
        doneToken: parsed.options.doneToken,
        requiredPaths: parsed.options.requiredPaths,
      });
      return stopWithJson(
        buildCompletionPayload({
          agentId: parsed.agentId,
          sessionKey: result.sessionKey,
          runId: parsed.options.runId,
          completion: result.completion,
          dispatchStatus: result.dispatchStatus,
          doneToken: parsed.options.doneToken,
          requiredPaths: parsed.options.requiredPaths,
          latestReply: result.latestReply,
          tokenSeen: result.tokenSeen,
          artifactsReady: result.artifactsReady,
          waitError: result.waitError,
        }),
      );
    }

    return invalidArguments(USAGE);
  } catch (err) {
    return stopWithJson({
      ok: false,
      error: "fixed_workers_failed",
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
