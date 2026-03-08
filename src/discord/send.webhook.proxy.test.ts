import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveDiscordAccountMock = vi.hoisted(() =>
  vi.fn(() => ({
    accountId: "runtime",
    config: {
      proxy: "http://proxy.test:8080",
    },
  })),
);

const resolveDiscordRestFetchMock = vi.hoisted(() => vi.fn());

vi.mock("./accounts.js", async () => {
  const actual = await vi.importActual<typeof import("./accounts.js")>("./accounts.js");
  return {
    ...actual,
    resolveDiscordAccount: (...args: unknown[]) => resolveDiscordAccountMock(...args),
  };
});

vi.mock("./monitor/rest-fetch.js", () => ({
  resolveDiscordRestFetch: (...args: unknown[]) => resolveDiscordRestFetchMock(...args),
}));

describe("sendWebhookMessageDiscord proxy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("global fetch should not be used for Discord webhook sends");
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes Discord webhook sends through the configured proxy fetch", async () => {
    const proxyFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "msg-2", channel_id: "thread-2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    resolveDiscordRestFetchMock.mockReturnValue(proxyFetch);

    const { sendWebhookMessageDiscord } = await import("./send.js");
    const result = await sendWebhookMessageDiscord("hello webhook", {
      webhookId: "wh-1",
      webhookToken: "tok-1",
      accountId: "runtime",
      threadId: "thread-2",
    });

    expect(resolveDiscordRestFetchMock).toHaveBeenCalledWith(
      "http://proxy.test:8080",
      expect.objectContaining({
        log: expect.any(Function),
        error: expect.any(Function),
        exit: expect.any(Function),
      }),
    );
    expect(proxyFetch).toHaveBeenCalledWith(
      "https://discord.com/api/v10/webhooks/wh-1/tok-1?wait=true&thread_id=thread-2",
      expect.objectContaining({
        method: "POST",
      }),
    );
    expect(result).toEqual({
      messageId: "msg-2",
      channelId: "thread-2",
    });
  });
});
