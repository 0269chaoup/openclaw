import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

const fixedWorkerOrchestratorMocks = vi.hoisted(() => ({
  listWorkers: vi.fn(async () => []),
  dispatch: vi.fn(async () => ({
    agentId: "writer",
    sessionKey: "agent:writer:main",
    bootstrapped: false,
    runId: "run-writer-1",
    idempotencyKey: "20260323-001:writer:attempt:1",
    status: "accepted",
  })),
  awaitCompletion: vi.fn(async () => ({
    agentId: "analyst",
    sessionKey: "agent:analyst:main",
    dispatchStatus: "timeout",
    completion: "completed_after_timeout",
    latestReply: "ANALYSIS_DONE:20260322-005",
    tokenSeen: true,
    artifactsReady: true,
    waitError: undefined,
  })),
}));

vi.mock("../../agents/tools/fixed-worker-orchestrator.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../agents/tools/fixed-worker-orchestrator.js")
  >("../../agents/tools/fixed-worker-orchestrator.js");
  return {
    ...actual,
    listWorkers: fixedWorkerOrchestratorMocks.listWorkers,
    dispatch: fixedWorkerOrchestratorMocks.dispatch,
    awaitCompletion: fixedWorkerOrchestratorMocks.awaitCompletion,
  };
});

const { handleFixedWorkersCommand } = await import("./commands-fixed-workers.js");

const emptyConfig = {} as OpenClawConfig;

describe("handleFixedWorkersCommand", () => {
  it("returns compact JSON for list requests", async () => {
    const workers = [
      {
        agentId: "research",
        sessionKey: "agent:research:main",
        status: "ready",
        exists: true,
      },
    ];
    fixedWorkerOrchestratorMocks.listWorkers.mockReset();
    fixedWorkerOrchestratorMocks.listWorkers.mockResolvedValueOnce(workers);

    const params = buildCommandTestParams("/fixed_workers list", emptyConfig);
    const result = await handleFixedWorkersCommand(params, true);

    expect(fixedWorkerOrchestratorMocks.listWorkers).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      shouldContinue: false,
      reply: {
        text: JSON.stringify({ ok: true, workers }),
      },
    });
  });

  it("parses await-completion options and returns completion JSON", async () => {
    fixedWorkerOrchestratorMocks.awaitCompletion.mockReset();
    fixedWorkerOrchestratorMocks.awaitCompletion.mockResolvedValueOnce({
      agentId: "analyst",
      sessionKey: "agent:analyst:main",
      dispatchStatus: "timeout",
      completion: "completed_after_timeout",
      latestReply: "ANALYSIS_DONE:20260322-005",
      tokenSeen: true,
      artifactsReady: true,
      waitError: undefined,
    });

    const params = buildCommandTestParams(
      "/fixed-workers await-completion analyst runId=run-1 timeoutSeconds=300 doneToken=ANALYSIS_DONE:20260322-005 requiredPaths=/tmp/analysis.json,/tmp/outline.md",
      emptyConfig,
    );
    const result = await handleFixedWorkersCommand(params, true);

    expect(fixedWorkerOrchestratorMocks.awaitCompletion).toHaveBeenCalledWith({
      agentId: "analyst",
      runId: "run-1",
      timeoutSeconds: 300,
      doneToken: "analysis_done:20260322-005",
      requiredPaths: ["/tmp/analysis.json", "/tmp/outline.md"],
      sessionKey: undefined,
    });
    expect(result).toEqual({
      shouldContinue: false,
      reply: {
        text: JSON.stringify({
          ok: true,
          agentId: "analyst",
          canonicalSessionKey: "agent:analyst:main",
          sessionKey: "agent:analyst:main",
          runId: "run-1",
          status: "completed_after_timeout",
          completion: "completed_after_timeout",
          dispatchStatus: "timeout",
          timedOut: true,
          doneTokenSeen: true,
          artifacts: {
            requiredPaths: ["/tmp/analysis.json", "/tmp/outline.md"],
            ready: true,
          },
          doneToken: "analysis_done:20260322-005",
          latestAssistantMessage: "ANALYSIS_DONE:20260322-005",
        }),
      },
    });
  });

  it("parses dispatch idempotencyKey and returns dispatch JSON", async () => {
    fixedWorkerOrchestratorMocks.dispatch.mockReset();
    fixedWorkerOrchestratorMocks.dispatch.mockResolvedValueOnce({
      agentId: "writer",
      sessionKey: "agent:writer:main",
      bootstrapped: false,
      runId: "run-writer-1",
      idempotencyKey: "20260323-001:writer:attempt:1",
      status: "accepted",
    });

    const params = buildCommandTestParams(
      "/fixed-workers dispatch writer idempotencyKey=20260323-001:writer:attempt:1 ANALYSIS_DONE:20260323-001",
      emptyConfig,
    );
    const result = await handleFixedWorkersCommand(params, true);

    expect(fixedWorkerOrchestratorMocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "writer",
        message: "analysis_done:20260323-001",
        idempotencyKey: "20260323-001:writer:attempt:1",
        sourceTool: "fixed_workers",
      }),
      {},
    );
    expect(result).toEqual({
      shouldContinue: false,
      reply: {
        text: JSON.stringify({
          ok: true,
          canonicalSessionKey: "agent:writer:main",
          agentId: "writer",
          sessionKey: "agent:writer:main",
          bootstrapped: false,
          runId: "run-writer-1",
          idempotencyKey: "20260323-001:writer:attempt:1",
          status: "accepted",
        }),
      },
    });
  });

  it("rejects completion commands without doneToken or requiredPaths", async () => {
    const params = buildCommandTestParams("/fixed-workers reconcile analyst", emptyConfig);
    const result = await handleFixedWorkersCommand(params, true);

    expect(result?.shouldContinue).toBe(false);
    const payload = JSON.parse(result?.reply?.text ?? "{}") as {
      ok?: boolean;
      error?: string;
      message?: string;
      usage?: string;
    };
    expect(payload).toMatchObject({
      ok: false,
      error: "invalid_arguments",
      message:
        "Usage: /fixed-workers reconcile <research|analyst|writer> doneToken=<token>|requiredPaths=<path1,path2> [runId=<id>] [sessionKey=<key>] At least one of doneToken= or requiredPaths= is required.",
    });
    expect(payload.usage).toContain("/fixed-workers reconcile");
  });
});
