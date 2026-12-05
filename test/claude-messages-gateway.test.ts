import { expect, test } from "bun:test";
import { startClaudeMessagesGateway } from "../src/claude/messages-gateway";

const mainModel = "claude-opus-5";
const subagentModel = "deepseek-v4.1-flash";
const mainKey = "test-allin";
const subagentKey = "test-opencode";

test("forwards Messages streams to two distinct routes without forwarding caller credentials", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const observation: unknown[] = [];
  const gateway = startClaudeMessagesGateway({
    routes: [
      {
        model: mainModel,
        baseUrl: "https://allincode.top",
        apiKey: mainKey,
      },
      {
        model: subagentModel,
        baseUrl: "https://opencode.ai/inference/go/anthropic",
        apiKey: subagentKey,
        sessionHeader: "opencode",
      },
    ],
    signal: new AbortController().signal,
    onRequest: (info) => observation.push(info),
    fetchUpstream: async (url, init) => {
      calls.push({ url: url.href, init });
      return new Response("event: message_stop\ndata: {}\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  try {
    for (const model of [mainModel, subagentModel]) {
      const request = (
        path: string,
        method = "POST",
        token = gateway.token,
        target = model,
      ) =>
        fetch(gateway.baseUrl + path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "x-api-key": "not-forwarded",
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "test-beta",
          },
          body:
            method === "POST"
              ? JSON.stringify({ model: target, stream: true })
              : undefined,
        });
      if (model === mainModel) {
        expect((await request("/other")).status).toBe(404);
        expect((await request("/v1/messages", "GET")).status).toBe(405);
        expect((await request("/v1/messages", "POST", "wrong")).status).toBe(
          401,
        );
        expect(
          (await request("/v1/messages", "POST", gateway.token, "unknown"))
            .status,
        ).toBe(400);
        expect(calls).toHaveLength(0);
      }
      const response = await request("/v1/messages?beta=true");
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      expect(await response.text()).toContain("message_stop");
    }

    expect(calls.map(({ url }) => url)).toEqual([
      "https://allincode.top/v1/messages?beta=true",
      "https://opencode.ai/inference/go/anthropic/v1/messages?beta=true",
    ]);
    expect(observation).toEqual([
      {
        model: mainModel,
        host: "allincode.top",
        method: "POST",
        path: "/v1/messages",
        status: 200,
        ok: true,
      },
      {
        model: subagentModel,
        host: "opencode.ai",
        method: "POST",
        path: "/v1/messages",
        status: 200,
        ok: true,
      },
    ]);
    for (const [index, call] of calls.entries()) {
      const headers = new Headers(call.init.headers);
      expect(headers.get("authorization")).toBe(
        `Bearer ${index ? subagentKey : mainKey}`,
      );
      expect(headers.get("anthropic-beta")).toBe("test-beta");
      expect(headers.get("x-api-key")).toBeNull();
      expect(call.init.redirect).toBe("manual");
    }
    expect(
      new Headers(calls[1]?.init.headers).get("x-opencode-session"),
    ).toMatch(/^ses_/);
  } finally {
    await gateway.stop();
  }
});

test("fails on missing keys and refuses redirects without leaking upstream data", async () => {
  const signal = new AbortController().signal;
  expect(() =>
    startClaudeMessagesGateway({
      routes: [
        { model: mainModel, baseUrl: "https://allincode.top", apiKey: mainKey },
        {
          model: subagentModel,
          baseUrl: "https://opencode.ai/inference/go/anthropic",
          apiKey: "",
        },
      ],
      signal,
    }),
  ).toThrow("valid API key");
  const gateway = startClaudeMessagesGateway({
    routes: [
      { model: mainModel, baseUrl: "https://allincode.top", apiKey: mainKey },
      {
        model: subagentModel,
        baseUrl: "https://opencode.ai/inference/go/anthropic",
        apiKey: subagentKey,
        sessionHeader: "opencode",
      },
    ],
    signal,
    fetchUpstream: async () =>
      new Response("sensitive content", {
        status: 307,
        headers: { location: "https://example.com" },
      }),
  });
  try {
    const response = await fetch(gateway.baseUrl + "/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${gateway.token}` },
      body: JSON.stringify({ model: mainModel }),
    });
    expect(response.status).toBe(502);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.text()).not.toContain("sensitive");
  } finally {
    await gateway.stop();
  }
});

test("cancellation aborts forwarding and closes the local listener", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const gateway = startClaudeMessagesGateway({
    routes: [
      { model: mainModel, baseUrl: "https://allincode.top", apiKey: mainKey },
      {
        model: subagentModel,
        baseUrl: "https://opencode.ai/inference/go/anthropic",
        apiKey: subagentKey,
        sessionHeader: "opencode",
      },
    ],
    signal: controller.signal,
    fetchUpstream: async (_url, init) => {
      const signal = init.signal!;
      started.resolve(signal);
      return await new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  });
  try {
    const request = fetch(gateway.baseUrl + "/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${gateway.token}` },
      body: JSON.stringify({ model: mainModel }),
    }).catch(() => undefined);
    const signal = await started.promise;
    controller.abort();
    await gateway.stop();
    expect(signal.aborted).toBe(true);
    await request;
    await expect(fetch(gateway.baseUrl)).rejects.toThrow();
  } finally {
    await gateway.stop();
  }
});
