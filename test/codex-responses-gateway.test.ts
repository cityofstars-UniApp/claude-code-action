import { afterEach, describe, expect, test } from "bun:test";
import {
  startResponsesGateway,
  type GatewayExecutionOptions,
  type ResponsesRoute,
} from "../src/codex/responses-gateway";

type GatewayOptions = Parameters<typeof startResponsesGateway>[0];
type Gateway = ReturnType<typeof startResponsesGateway>;
type RegisterFixture = {
  routes: readonly Omit<ResponsesRoute, "role" | "provider">[];
  onRequest?: (
    info: Pick<
      Parameters<NonNullable<GatewayExecutionOptions["onRequest"]>>[0],
      "model" | "host" | "method" | "status" | "path"
    > & { ok: boolean },
  ) => void;
};

const activeGateways = new Set<Gateway>();

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function registerFixture(
  gateway: Gateway,
  options: RegisterFixture,
  signal: AbortSignal,
) {
  return gateway.register({
    ...options,
    signal,
    attemptIndex: 1,
    turnKind: "initial",
    routes: options.routes.map((route, index) => ({
      ...route,
      provider: "fixture",
      role: index === 0 ? "main" : "subagent",
    })),
    onRequest: ({ model, host, method, status, path }) =>
      options.onRequest?.({
        model,
        host,
        method,
        status,
        path,
        ok: status >= 200 && status < 300,
      }),
  });
}

function startGateway(options: GatewayOptions & RegisterFixture) {
  const gateway = startResponsesGateway({
    ...options,
    policy: { spacingMs: 0, refillMs: 1 },
  });
  activeGateways.add(gateway);
  return { ...gateway, ...registerFixture(gateway, options, options.signal) };
}

async function stopGateway(gateway: Gateway): Promise<void> {
  await gateway.stop();
}

async function withTimeout<T>(
  promise: Promise<T>,
  message: string,
  milliseconds = 1_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readBody(body: RequestInit["body"]): Promise<string> {
  return await new Response(body).text();
}

function headersFor(init: RequestInit): Headers {
  return new Headers(init.headers);
}

afterEach(async () => {
  for (const gateway of [...activeGateways].reverse()) {
    activeGateways.delete(gateway);
    try {
      await gateway.stop();
    } catch {
      // A failed assertion should not leave the rest of the listeners running.
    }
  }
});

describe("startResponsesGateway", () => {
  test("routes distinct models and forwards request JSON byte-for-byte", async () => {
    const calls: Array<{
      url: string;
      isUrl: boolean;
      method: string | undefined;
      redirect: RequestInit["redirect"];
      authorization: string | null;
      contentType: string | null;
      privateHeader: string | null;
      body: string;
    }> = [];
    const observed: Array<{
      model: string;
      host: string;
      method: string;
      path: string;
      status: number;
      ok: boolean;
    }> = [];
    const apiKeyA = "upstream-key-alpha";
    const apiKeyB = "upstream-key-beta";

    const gateway = startGateway({
      routes: [
        {
          model: "route-alpha",
          baseUrl: "https://alpha.example.test/v1",
          apiKey: apiKeyA,
        },
        {
          model: "route-beta",
          baseUrl: "https://beta.example.test/openai/v1",
          apiKey: apiKeyB,
        },
      ],
      signal: new AbortController().signal,
      onRequest: (info) => observed.push(info),
      fetchUpstream: async (url, init) => {
        const headers = headersFor(init);
        calls.push({
          url: url.href,
          isUrl: url instanceof URL,
          method: init.method,
          redirect: init.redirect,
          authorization: headers.get("authorization"),
          contentType: headers.get("content-type"),
          privateHeader: headers.get("x-client-private"),
          body: await readBody(init.body),
        });
        return Response.json({ routedTo: url.hostname });
      },
    });

    expect(gateway.baseUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/nodes\/[0-9a-f]{32}\/v1$/,
    );
    expect(gateway.token.length).toBeGreaterThanOrEqual(32);
    expect(gateway.token).not.toBe(apiKeyA);
    expect(gateway.token).not.toBe(apiKeyB);

    const bodyA = `{
  "model": "route-alpha",
  "input": "keep this JSON exactly",
  "metadata": { "trace": "alpha", "attempt": 1 }
}`;
    const bodyB = `{"model":"route-beta","input":"second route","metadata":{"trace":"beta"}}`;

    const responseA = await fetch(`${gateway.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${gateway.token}`,
        "content-type": "application/json",
        "x-client-private": "must-not-reach-upstream",
      },
      body: bodyA,
    });
    expect(responseA.status).toBe(200);
    expect(await responseA.json()).toEqual({ routedTo: "alpha.example.test" });

    const responseB = await fetch(`${gateway.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${gateway.token}`,
        "content-type": "application/json",
      },
      body: bodyB,
    });
    expect(responseB.status).toBe(200);
    expect(await responseB.json()).toEqual({ routedTo: "beta.example.test" });

    expect(calls).toEqual([
      {
        url: "https://alpha.example.test/v1/responses",
        isUrl: true,
        method: "POST",
        redirect: "manual",
        authorization: `Bearer ${apiKeyA}`,
        contentType: "application/json",
        privateHeader: null,
        body: bodyA,
      },
      {
        url: "https://beta.example.test/openai/v1/responses",
        isUrl: true,
        method: "POST",
        redirect: "manual",
        authorization: `Bearer ${apiKeyB}`,
        contentType: "application/json",
        privateHeader: null,
        body: bodyB,
      },
    ]);
    expect(observed).toEqual([
      {
        model: "route-alpha",
        host: "alpha.example.test",
        method: "POST",
        path: "/v1/responses",
        status: 200,
        ok: true,
      },
      {
        model: "route-beta",
        host: "beta.example.test",
        method: "POST",
        path: "/v1/responses",
        status: 200,
        ok: true,
      },
    ]);

    const secondGateway = startGateway({
      routes: [
        {
          model: "route-alpha",
          baseUrl: "https://alpha.example.test/v1",
          apiKey: apiKeyA,
        },
        {
          model: "route-beta",
          baseUrl: "https://beta.example.test/openai/v1",
          apiKey: apiKeyB,
        },
      ],
      signal: new AbortController().signal,
      fetchUpstream: async () => Response.json({ unused: true }),
    });
    expect(secondGateway.token).not.toBe(gateway.token);
  });

  test("streams SSE bytes without buffering the upstream response", async () => {
    const encoder = new TextEncoder();
    const releaseSecondChunk = deferred<void>();
    const firstChunk =
      'event: response.output_text.delta\ndata: {"delta":"hel"}\n\n';
    const secondChunk = 'event: response.completed\ndata: {"done":true}\n\n';
    let streamCancelled = false;

    const gateway = startGateway({
      routes: [
        {
          model: "stream-model",
          baseUrl: "https://stream.example.test/v1",
          apiKey: "stream-key",
        },
        {
          model: "unused-model",
          baseUrl: "https://unused.example.test/v1",
          apiKey: "unused-key",
        },
      ],
      signal: new AbortController().signal,
      fetchUpstream: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(firstChunk));
              void releaseSecondChunk.promise.then(() => {
                if (streamCancelled) return;
                controller.enqueue(encoder.encode(secondChunk));
                controller.close();
              });
            },
            cancel() {
              streamCancelled = true;
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream; charset=utf-8",
              "x-upstream-header": "preserved",
            },
          },
        ),
    });

    const response = await withTimeout(
      fetch(`${gateway.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${gateway.token}`,
          "content-type": "application/json",
        },
        body: '{"model":"stream-model","stream":true,"input":"hello"}',
      }),
      "the gateway did not start the SSE response",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body!.getReader();
    try {
      const first = await withTimeout(
        reader.read(),
        "the gateway buffered the first SSE chunk",
      );
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toBe(firstChunk);

      releaseSecondChunk.resolve(undefined);
      const second = await withTimeout(
        reader.read(),
        "the gateway did not release the remaining SSE chunk",
      );
      expect(second.done).toBe(false);
      expect(new TextDecoder().decode(second.value)).toBe(secondChunk);

      expect(await reader.read()).toEqual({ done: true, value: undefined });
    } finally {
      releaseSecondChunk.resolve(undefined);
      await reader.cancel().catch(() => {});
    }
  });

  test("maps the native Codex session ID only on the OpenCode Go route", async () => {
    const calls: Array<{
      url: string;
      session: string | null;
      userAgent: string | null;
      auth: string | null;
    }> = [];
    const gateway = startGateway({
      routes: [
        {
          model: "main",
          baseUrl: "https://allincode.top/v1",
          apiKey: "main-key",
        },
        {
          model: "deepseek-v4.1-flash",
          baseUrl: "https://opencode.ai/inference/go/openai/v1",
          apiKey: "subagent-key",
          sessionHeader: "opencode",
        },
      ],
      signal: new AbortController().signal,
      fetchUpstream: async (url, init) => {
        const headers = headersFor(init);
        expect(headers.has("session-id")).toBe(false);
        calls.push({
          url: url.href,
          session: headers.get("x-opencode-session"),
          userAgent: headers.get("user-agent"),
          auth: headers.get("authorization"),
        });
        return Response.json({});
      },
    });

    async function request(model: string, sessionId?: string) {
      const headers = new Headers({
        authorization: `Bearer ${gateway.token}`,
        "x-opencode-session": "untrusted-override",
      });
      if (sessionId !== undefined) headers.set("session-id", sessionId);
      const response = await fetch(`${gateway.baseUrl}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model }),
      });
      await response.arrayBuffer();
      return response.status;
    }

    expect(await request("deepseek-v4.1-flash")).toBe(400);
    expect(await request("deepseek-v4.1-flash", "one, two")).toBe(400);
    expect(calls).toHaveLength(0);
    expect(await request("main", "main-session")).toBe(200);
    expect(await request("deepseek-v4.1-flash", "child-session")).toBe(200);
    expect(await request("deepseek-v4.1-flash", "child-session")).toBe(200);
    expect(calls).toEqual([
      {
        url: "https://allincode.top/v1/responses",
        session: null,
        userAgent: null,
        auth: "Bearer main-key",
      },
      ...Array.from({ length: 2 }, () => ({
        url: "https://opencode.ai/inference/go/openai/v1/responses",
        session: "child-session",
        userAgent: "claude-code-action-codex-gateway/1.0",
        auth: "Bearer subagent-key",
      })),
    ]);
  });

  test("routes one model while injecting the required provider session header", async () => {
    const calls: Array<{ session: string | null; userAgent: string | null }> =
      [];
    const gateway = startGateway({
      routes: [
        {
          model: "single-opencode",
          baseUrl: "https://opencode.example.test/v1",
          apiKey: "upstream-key",
          sessionHeader: "opencode",
        },
      ],
      signal: new AbortController().signal,
      fetchUpstream: async (_url, init) => {
        const headers = headersFor(init);
        calls.push({
          session: headers.get("x-opencode-session"),
          userAgent: headers.get("user-agent"),
        });
        return Response.json({ ok: true });
      },
    });

    const response = await fetch(gateway.baseUrl + "/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${gateway.token}`,
        "content-type": "application/json",
        "session-id": "session-1",
      },
      body: JSON.stringify({ model: "single-opencode", input: "test" }),
    });

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        session: "session-1",
        userAgent: "claude-code-action-codex-gateway/1.0",
      },
    ]);
    await stopGateway(gateway);
  });

  test("rejects invalid route configurations without contacting upstream", () => {
    let upstreamCalls = 0;
    const fetchUpstream = async () => {
      upstreamCalls += 1;
      return Response.json({ unused: true });
    };
    const signal = new AbortController().signal;
    const alpha = {
      model: "alpha",
      baseUrl: "https://alpha.example.test/v1",
      apiKey: "alpha-key",
    };
    const beta = {
      model: "beta",
      baseUrl: "https://beta.example.test/v1",
      apiKey: "beta-key",
    };

    const gateway = startResponsesGateway({ signal, fetchUpstream });
    activeGateways.add(gateway);
    expect(() => registerFixture(gateway, { routes: [] }, signal)).toThrow(
      "one or two distinct models",
    );
    expect(() =>
      registerFixture(
        gateway,
        { routes: [alpha, { ...beta, model: alpha.model }] },
        signal,
      ),
    ).toThrow("one or two distinct models");
    expect(() =>
      registerFixture(
        gateway,
        {
          routes: [{ ...alpha, baseUrl: "http://alpha.example.test/v1" }, beta],
        },
        signal,
      ),
    ).toThrow("clean HTTPS base URL");
  });

  test("rejects invalid paths, models, and credentials before upstream", async () => {
    let upstreamCalls = 0;
    let observedCalls = 0;
    const gateway = startGateway({
      routes: [
        {
          model: "valid-model",
          baseUrl: "https://valid.example.test/v1",
          apiKey: "valid-upstream-key",
        },
        {
          model: "other-model",
          baseUrl: "https://other.example.test/v1",
          apiKey: "other-upstream-key",
        },
      ],
      signal: new AbortController().signal,
      onRequest: () => {
        observedCalls += 1;
      },
      fetchUpstream: async () => {
        upstreamCalls += 1;
        return Response.json({ unexpected: true });
      },
    });

    const validAuth = `Bearer ${gateway.token}`;
    const cases: Array<{
      path: string;
      init: RequestInit;
      status: number;
    }> = [
      {
        path: "/not-responses",
        init: {
          method: "POST",
          headers: { authorization: validAuth },
          body: '{"model":"valid-model"}',
        },
        status: 404,
      },
      {
        path: "/responses?query=not-allowed",
        init: {
          method: "POST",
          headers: { authorization: validAuth },
          body: '{"model":"valid-model"}',
        },
        status: 404,
      },
      {
        path: "/responses",
        init: { method: "GET", headers: { authorization: validAuth } },
        status: 405,
      },
      {
        path: "/responses",
        init: {
          method: "POST",
          headers: {
            authorization: validAuth,
            "content-type": "application/json",
          },
          body: '{"model":"unknown-model"}',
        },
        status: 400,
      },
      {
        path: "/responses",
        init: {
          method: "POST",
          headers: {
            authorization: validAuth,
            "content-type": "application/json",
          },
          body: "{not valid JSON",
        },
        status: 400,
      },
      {
        path: "/responses",
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"model":"valid-model"}',
        },
        status: 401,
      },
      {
        path: "/responses",
        init: {
          method: "POST",
          headers: {
            authorization: "Bearer wrong-token",
            "content-type": "application/json",
          },
          body: '{"model":"valid-model"}',
        },
        status: 401,
      },
      {
        path: "/responses",
        init: {
          method: "POST",
          headers: {
            authorization: "Basic dXNlcjpwYXNz",
            "content-type": "application/json",
          },
          body: '{"model":"valid-model"}',
        },
        status: 401,
      },
    ];

    for (const requestCase of cases) {
      const response = await fetch(`${gateway.baseUrl}${requestCase.path}`, {
        ...requestCase.init,
      });
      expect(response.status).toBe(requestCase.status);
      await response.arrayBuffer();
    }

    expect(upstreamCalls).toBe(0);
    expect(observedCalls).toBe(0);
  });

  test("uses manual redirects and never forwards an upstream 3xx", async () => {
    const redirectStatuses = [301, 302, 303, 307, 308];
    const redirectModes: Array<RequestInit["redirect"]> = [];
    const observed: Array<{
      model: string;
      host: string;
      method: string;
      path: string;
      status: number;
      ok: boolean;
    }> = [];
    let callIndex = 0;

    const gateway = startGateway({
      routes: [
        {
          model: "redirect-model",
          baseUrl: "https://redirect.example.test/v1",
          apiKey: "redirect-upstream-key",
        },
        {
          model: "other-model",
          baseUrl: "https://other.example.test/v1",
          apiKey: "other-upstream-key",
        },
      ],
      signal: new AbortController().signal,
      onRequest: (info) => observed.push(info),
      fetchUpstream: async (_url, init) => {
        redirectModes.push(init.redirect);
        const status = redirectStatuses[callIndex++]!;
        return new Response(null, {
          status,
          headers: { location: "https://attacker.example.test/steal" },
        });
      },
    });

    for (const status of redirectStatuses) {
      const response = await fetch(`${gateway.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${gateway.token}`,
          "content-type": "application/json",
        },
        body: '{"model":"redirect-model"}',
      });
      expect(response.status).toBe(502);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toEqual({
        error: { message: "Responses upstream redirects are disabled" },
      });
      expect(status).toBeLessThan(400);
    }

    expect(redirectModes).toEqual([
      "manual",
      "manual",
      "manual",
      "manual",
      "manual",
    ]);
    expect(observed).toEqual(
      redirectStatuses.map((status) => ({
        model: "redirect-model",
        host: "redirect.example.test",
        method: "POST",
        path: "/v1/responses",
        status,
        ok: false,
      })),
    );
  });

  test("stop aborts an in-flight upstream request and closes the listener", async () => {
    const upstreamStarted = deferred<void>();
    const upstreamAborted = deferred<void>();
    let upstreamSignal: AbortSignal | null | undefined;

    const gateway = startGateway({
      routes: [
        {
          model: "slow-model",
          baseUrl: "https://slow.example.test/v1",
          apiKey: "slow-upstream-key",
        },
        {
          model: "other-model",
          baseUrl: "https://other.example.test/v1",
          apiKey: "other-upstream-key",
        },
      ],
      signal: new AbortController().signal,
      fetchUpstream: async (_url, init) => {
        upstreamSignal = init.signal;
        upstreamStarted.resolve(undefined);
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          const abort = () => {
            upstreamAborted.resolve(undefined);
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      },
    });

    const clientRequest = fetch(`${gateway.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${gateway.token}`,
        "content-type": "application/json",
      },
      body: '{"model":"slow-model"}',
    }).catch(() => undefined);

    await withTimeout(upstreamStarted.promise, "upstream was not called");
    expect(upstreamSignal?.aborted).toBe(false);

    await stopGateway(gateway);
    await withTimeout(
      upstreamAborted.promise,
      "stop did not abort the upstream request",
    );
    expect(upstreamSignal?.aborted).toBe(true);
    await withTimeout(clientRequest, "the gateway request did not settle");

    await expect(
      fetch(`${gateway.baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${gateway.token}` },
        body: '{"model":"slow-model"}',
      }),
    ).rejects.toThrow();
  });

  test("aborting the supplied signal aborts upstream and tears down the listener", async () => {
    const controller = new AbortController();
    const upstreamStarted = deferred<void>();
    const upstreamAborted = deferred<void>();
    let upstreamSignal: AbortSignal | null | undefined;

    const gateway = startGateway({
      routes: [
        {
          model: "cancelled-model",
          baseUrl: "https://cancelled.example.test/v1",
          apiKey: "cancelled-upstream-key",
        },
        {
          model: "other-model",
          baseUrl: "https://other.example.test/v1",
          apiKey: "other-upstream-key",
        },
      ],
      signal: controller.signal,
      fetchUpstream: async (_url, init) => {
        upstreamSignal = init.signal;
        upstreamStarted.resolve(undefined);
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          const abort = () => {
            upstreamAborted.resolve(undefined);
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      },
    });

    const clientRequest = fetch(`${gateway.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${gateway.token}`,
        "content-type": "application/json",
      },
      body: '{"model":"cancelled-model"}',
    }).catch(() => undefined);

    await withTimeout(upstreamStarted.promise, "upstream was not called");
    controller.abort();

    await withTimeout(
      upstreamAborted.promise,
      "cancellation did not abort the upstream request",
    );
    expect(upstreamSignal?.aborted).toBe(true);
    await withTimeout(clientRequest, "the cancelled request did not settle");

    await stopGateway(gateway);
    await expect(
      fetch(`${gateway.baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${gateway.token}` },
        body: '{"model":"cancelled-model"}',
      }),
    ).rejects.toThrow();
  });
});
