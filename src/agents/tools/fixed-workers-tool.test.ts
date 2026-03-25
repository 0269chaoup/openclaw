import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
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
  reconcileOutcome: vi.fn(async () => ({
    agentId: "analyst",
    sessionKey: "agent:analyst:main",
    completion: "completed",
    latestReply: "ANALYSIS_DONE:20260322-005",
    tokenSeen: true,
    artifactsReady: true,
  })),
}));

vi.mock("./fixed-worker-orchestrator.js", async () => {
  const actual = await vi.importActual<typeof import("./fixed-worker-orchestrator.js")>(
    "./fixed-worker-orchestrator.js",
  );
  return {
    ...actual,
    dispatch: mocks.dispatch,
    awaitCompletion: mocks.awaitCompletion,
    reconcileOutcome: mocks.reconcileOutcome,
  };
});

import { createFixedWorkersTool } from "./fixed-workers-tool.js";

describe("fixed_workers tool", () => {
  it("includes v2 completion actions in the schema", () => {
    const tool = createFixedWorkersTool();
    const actionEnum =
      (
        tool.parameters as {
          properties?: { action?: { enum?: string[] } };
        }
      ).properties?.action?.enum ?? [];

    expect(actionEnum).toEqual(expect.arrayContaining(["reconcile", "await_completion"]));
  });

  it("maps await_completion results to the public completion payload", async () => {
    const tool = createFixedWorkersTool();
    const result = await tool.execute("call-1", {
      action: "await_completion",
      agentId: "analyst",
      runId: "run-1",
      timeoutSeconds: 300,
      doneToken: "ANALYSIS_DONE:20260322-005",
      requiredPaths: ["/tmp/analysis.json", "/tmp/outline.md"],
    });

    expect(mocks.awaitCompletion).toHaveBeenCalledWith(
      {
        agentId: "analyst",
        sessionKey: undefined,
        runId: "run-1",
        timeoutSeconds: 300,
        doneToken: "ANALYSIS_DONE:20260322-005",
        requiredPaths: ["/tmp/analysis.json", "/tmp/outline.md"],
      },
      expect.objectContaining({
        gatewayUrl: undefined,
        gatewayToken: undefined,
        timeoutMs: undefined,
      }),
    );
    expect((result as { details?: unknown }).details).toEqual({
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
      doneToken: "ANALYSIS_DONE:20260322-005",
      latestAssistantMessage: "ANALYSIS_DONE:20260322-005",
    });
  });

  it("passes idempotencyKey through dispatch responses", async () => {
    const tool = createFixedWorkersTool();
    const result = await tool.execute("call-dispatch", {
      action: "dispatch",
      agentId: "writer",
      message: "ANALYSIS_DONE:20260323-001",
      idempotencyKey: "20260323-001:writer:attempt:1",
    });

    expect(mocks.dispatch).toHaveBeenCalledWith(
      {
        agentId: "writer",
        message: "ANALYSIS_DONE:20260323-001",
        timeoutSeconds: undefined,
        idempotencyKey: "20260323-001:writer:attempt:1",
        sourceTool: "fixed_workers",
      },
      expect.any(Object),
    );
    expect((result as { details?: unknown }).details).toEqual({
      ok: true,
      canonicalSessionKey: "agent:writer:main",
      agentId: "writer",
      sessionKey: "agent:writer:main",
      bootstrapped: false,
      runId: "run-writer-1",
      idempotencyKey: "20260323-001:writer:attempt:1",
      status: "accepted",
    });
  });

  it("rejects reconcile calls without completion criteria", async () => {
    const tool = createFixedWorkersTool();

    await expect(
      tool.execute("call-2", {
        action: "reconcile",
        agentId: "analyst",
      }),
    ).rejects.toThrow(/doneToken or requiredPaths required/);
  });
});
