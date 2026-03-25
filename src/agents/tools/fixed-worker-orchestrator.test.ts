import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  callGateway: vi.fn(),
}));

vi.mock("./gateway.js", async () => {
  const actual = await vi.importActual<typeof import("./gateway.js")>("./gateway.js");
  return {
    ...actual,
    callGatewayTool: (...args: unknown[]) => mocks.callGatewayTool(...args),
  };
});

vi.mock("../../gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => mocks.callGateway(...args),
}));

import { awaitCompletion, dispatch, reconcileOutcome } from "./fixed-worker-orchestrator.js";

function assistantMessage(text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
  };
}

describe("fixed worker orchestrator completion", () => {
  let tempDir = "";

  function writeArtifact(name: string, contents: string): string {
    const artifactPath = path.join(tempDir, name);
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, contents, "utf8");
    return artifactPath;
  }

  beforeEach(() => {
    mocks.callGatewayTool.mockReset();
    mocks.callGateway.mockReset();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fixed-worker-orchestrator-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("marks reconcileOutcome completed when token and artifacts are ready", async () => {
    const requiredPaths = [
      writeArtifact("analysis.json", "[{}]"),
      writeArtifact("outline.md", "# Outline"),
      writeArtifact("decisions.json", "{}"),
    ];
    mocks.callGatewayTool.mockResolvedValueOnce({
      messages: [assistantMessage("ANALYSIS_DONE:20260322-005")],
    });

    const result = await reconcileOutcome({
      agentId: "analyst",
      doneToken: "ANALYSIS_DONE:20260322-005",
      requiredPaths,
    });

    expect(result).toMatchObject({
      agentId: "analyst",
      sessionKey: "agent:analyst:main",
      completion: "completed",
      tokenSeen: true,
      artifactsReady: true,
      latestReply: "ANALYSIS_DONE:20260322-005",
    });
  });

  it("returns completed_after_timeout when artifacts are reconciled after wait timeout", async () => {
    const requiredPaths = [
      writeArtifact("analysis.json", "[{}]"),
      writeArtifact("outline.md", "# Outline"),
      writeArtifact("decisions.json", "{}"),
    ];
    mocks.callGatewayTool.mockResolvedValueOnce({ status: "timeout" }).mockResolvedValueOnce({
      messages: [assistantMessage("ANALYSIS_DONE:20260322-005")],
    });

    const result = await awaitCompletion({
      agentId: "analyst",
      runId: "run-1",
      timeoutSeconds: 300,
      doneToken: "ANALYSIS_DONE:20260322-005",
      requiredPaths,
    });

    expect(result).toMatchObject({
      agentId: "analyst",
      sessionKey: "agent:analyst:main",
      dispatchStatus: "timeout",
      completion: "completed_after_timeout",
      tokenSeen: true,
      artifactsReady: true,
      latestReply: "ANALYSIS_DONE:20260322-005",
    });
  });

  it("returns failed when the worker exits ok without the required completion signals", async () => {
    mocks.callGatewayTool.mockResolvedValueOnce({ status: "ok" }).mockResolvedValueOnce({
      messages: [assistantMessage("still working")],
    });

    const result = await awaitCompletion({
      agentId: "analyst",
      runId: "run-2",
      timeoutSeconds: 300,
      doneToken: "ANALYSIS_DONE:20260322-005",
      requiredPaths: [path.join(tempDir, "analysis.json")],
    });

    expect(result).toMatchObject({
      dispatchStatus: "ok",
      completion: "failed",
      tokenSeen: false,
      artifactsReady: false,
    });
  });

  it("returns failed and exposes waitError when agent.wait reports an explicit error", async () => {
    const requiredPaths = [writeArtifact("analysis.json", "[{}]")];
    mocks.callGatewayTool
      .mockResolvedValueOnce({ status: "error", error: "worker crashed" })
      .mockResolvedValueOnce({
        messages: [assistantMessage("ANALYSIS_DONE:20260322-005")],
      });

    const result = await awaitCompletion({
      agentId: "analyst",
      runId: "run-3",
      timeoutSeconds: 300,
      doneToken: "ANALYSIS_DONE:20260322-005",
      requiredPaths,
    });

    expect(result).toMatchObject({
      dispatchStatus: "error",
      completion: "failed",
      waitError: "worker crashed",
    });
  });

  it("reuses a caller-provided idempotencyKey for dispatch", async () => {
    mocks.callGatewayTool.mockResolvedValueOnce({
      sessions: [{ key: "agent:writer:main" }],
    });
    mocks.callGateway.mockResolvedValueOnce({ runId: "run-writer-1" });

    const result = await dispatch({
      agentId: "writer",
      message: "ANALYSIS_DONE:20260323-001",
      idempotencyKey: "20260323-001:writer:attempt:1",
    });

    expect(mocks.callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "agent",
        params: expect.objectContaining({
          idempotencyKey: "20260323-001:writer:attempt:1",
        }),
      }),
    );
    expect(result).toMatchObject({
      agentId: "writer",
      sessionKey: "agent:writer:main",
      runId: "run-writer-1",
      idempotencyKey: "20260323-001:writer:attempt:1",
      status: "accepted",
    });
  });
});
