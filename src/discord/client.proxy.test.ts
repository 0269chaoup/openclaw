import { beforeEach, describe, expect, it, vi } from "vitest";

const loadConfigMock = vi.hoisted(() =>
  vi.fn(() => ({
    channels: {
      discord: {
        proxy: "http://proxy.test:8080",
      },
    },
  })),
);

const resolveDiscordRestFetchMock = vi.hoisted(() => vi.fn());

vi.mock("../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
  return {
    ...actual,
    loadConfig: (..._args: unknown[]) => loadConfigMock(),
  };
});

vi.mock("./monitor/rest-fetch.js", () => ({
  resolveDiscordRestFetch: (...args: unknown[]) => resolveDiscordRestFetchMock(...args),
}));

describe("createDiscordClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("routes outbound Discord REST calls through the configured proxy fetch", async () => {
    const proxyFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    resolveDiscordRestFetchMock.mockReturnValue(proxyFetch);

    const { createDiscordClient } = await import("./client.js");
    const { rest } = createDiscordClient({ token: "discord-token" });
    const result = await rest.get("/oauth2/applications/@me");

    expect(resolveDiscordRestFetchMock).toHaveBeenCalledWith(
      "http://proxy.test:8080",
      expect.objectContaining({
        log: expect.any(Function),
        error: expect.any(Function),
        exit: expect.any(Function),
      }),
    );
    expect(proxyFetch).toHaveBeenCalledWith(
      "https://discord.com/api/oauth2/applications/@me",
      expect.objectContaining({
        method: "GET",
        headers: expect.any(Headers),
      }),
    );
    expect(result).toEqual({ ok: true });
  });
});
