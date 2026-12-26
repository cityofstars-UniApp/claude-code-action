import { afterEach, expect, test } from "bun:test";
import {
  startResponsesGateway,
  type GatewayRequestDiagnostic,
  type ResponsesGatewayExecution,
} from "../src/codex/responses-gateway";
import {
  RESPONSES_POLICY,
  ResponsesBucket,
  gatewayCounts,
  retryAfterMs,
  type GatewayClock,
} from "../src/codex/responses-limiter";
import {
  createCodexReduction,
  finishCodexReduction,
  reduceCodexEvent,
} from "../base-action/src/backends/codex/execution";

class FakeClock implements GatewayClock {
  #now = 0;
  readonly timers = new Map<() => void, number>();
  now = () => this.#now;
  wallNow = () => Date.UTC(2026, 0, 1) + this.#now;
  schedule(delay: number, task: () => void) {
    this.timers.set(task, this.#now + delay);
    return () => {
      this.timers.delete(task);
    };
  }
  tick(to: number) {
    for (;;) {
      const next = [...this.timers].sort((a, b) => a[1] - b[1])[0];
      if (!next || next[1] > to) break;
      this.#now = next[1];
      this.timers.delete(next[0]);
      next[0]();
    }
    this.#now = to;
  }
}

async function until(ready: () => boolean) {
  const deadline = Date.now() + 1500;
  while (!ready()) {
    if (Date.now() >= deadline)
      throw new Error("Gateway did not reach the expected state");
    await Bun.sleep(1);
  }
}

const gateways = new Set<ReturnType<typeof startResponsesGateway>>();
afterEach(async () => {
  await Promise.all([...gateways].map((gateway) => gateway.stop()));
  gateways.clear();
});

function fixture(
  options: Omit<Parameters<typeof startResponsesGateway>[0], "signal">,
) {
  const lifetime = new AbortController();
  const clock = new FakeClock();
  const gateway = startResponsesGateway({
    clock,
    random: () => 0,
    ...options,
    signal: lifetime.signal,
  });
  gateways.add(gateway);
  const records: GatewayRequestDiagnostic[] = [];
  function register(
    stageId = "review",
    attemptIndex = 1,
    turnKind: "initial" | "resume" = "initial",
    model = "main",
    baseUrl = "https://upstream.test/v1/",
    provider = "fixture",
  ) {
    return gateway.register({
      routes: [
        {
          role: "main",
          model,
          baseUrl,
          provider,
          apiKey: "secret-key-" + model,
          sessionHeader: "opencode",
        },
      ],
      signal: new AbortController().signal,
      stageId,
      attemptIndex,
      turnKind,
      onRequest: (record) => records.push(record),
    });
  }
  return { gateway, clock, records, register, lifetime };
}

function registerDual(f: ReturnType<typeof fixture>, stageId = "review") {
  return f.gateway.register({
    routes: [
      {
        role: "main",
        provider: "fixture",
        baseUrl: "https://upstream.test/v1",
        model: "main",
        apiKey: "secret-key",
      },
      {
        role: "subagent",
        provider: "fixture",
        baseUrl: "https://upstream.test/v1",
        model: "alternate",
        apiKey: "secret-key",
      },
    ],
    signal: new AbortController().signal,
    stageId,
    attemptIndex: 1,
    turnKind: "initial",
    onRequest: (record) => f.records.push(record),
  });
}

function send(
  execution: ResponsesGatewayExecution,
  model = "main",
  signal?: AbortSignal,
) {
  return fetch(execution.baseUrl + "/responses", {
    method: "POST",
    headers: {
      authorization: "Bearer " + execution.token,
      "session-id": "secret-session",
    },
    body: JSON.stringify({ model, input: "secret-prompt" }),
    signal,
  });
}

test("new resume and retry registrations inherit cooldown, while independent upstream buckets proceed", async () => {
  let attempts = 0;
  const f = fixture({
    policy: { maxAttempts: 1 },
    fetchUpstream: async () =>
      ++attempts === 1
        ? new Response("secret-error", {
            status: 429,
            headers: { "retry-after": "5" },
          })
        : new Response("secret-response"),
  });
  const initial = f.register();
  const failed = await send(initial);
  expect(failed.status).toBe(429);
  expect(await failed.text()).not.toContain("secret-error");
  initial.revoke();
  const resume = f.register(
    "review",
    1,
    "resume",
    "alternate",
    "https://UPSTREAM.test:443/v1",
  );
  const retry = f.register("review", 2);
  const independent = f.register(
    "peer",
    1,
    "initial",
    "main",
    "https://upstream.test/other",
  );
  for (const next of [resume, retry, independent]) {
    expect(next.token).toBe(initial.token);
    expect(new URL(next.baseUrl).origin).toBe(new URL(initial.baseUrl).origin);
  }
  expect(new Set([initial, resume, retry].map((e) => e.baseUrl)).size).toBe(3);
  expect((await send(initial)).status).toBe(404);

  const resumed = send(resume, "alternate");
  await until(() => f.gateway.summary().queued === 1);
  const retried = send(retry);
  await until(() => f.gateway.summary().queued === 2);
  expect(await (await send(independent)).text()).toBe("secret-response");
  f.clock.tick(4999);
  expect(attempts).toBe(2);
  f.clock.tick(5000);
  expect(await (await resumed).text()).toBe("secret-response");
  f.clock.tick(5250);
  expect(await (await retried).text()).toBe("secret-response");
  expect(f.gateway.summary()).toMatchObject({
    logicalRequests: 4,
    upstreamAttempts: 4,
    retries: 0,
    rateLimited: 1,
    throttled: 2,
    peakQueueDepth: 2,
    longestQueueWaitMs: 5250,
    buckets: [
      {
        provider: "fixture",
        origin: "https://upstream.test",
        path: "/v1/responses",
      },
      {
        provider: "fixture",
        origin: "https://upstream.test",
        path: "/other/responses",
      },
    ],
  });
  expect(f.records).toContainEqual(
    expect.objectContaining({
      stageId: "review",
      attemptIndex: 1,
      turnKind: "resume",
      cooldownWaitMs: 5000,
      outcome: "success",
    }),
  );
  expect(f.records).toContainEqual(
    expect.objectContaining({
      stageId: "review",
      attemptIndex: 2,
      turnKind: "initial",
      outcome: "success",
    }),
  );
  for (const secret of [
    "secret-key",
    "secret-session",
    "secret-prompt",
    "secret-error",
    "secret-response",
    initial.token,
  ]) {
    expect(
      JSON.stringify({ records: f.records, summary: f.gateway.summary() }),
    ).not.toContain(secret);
  }
  f.lifetime.abort();
  await expect(send(resume, "alternate")).rejects.toThrow();
});

test.each([429, 500, 502, 503, 504, "network"] as const)(
  "retries pre-response failure %s with the same input, behind already queued callers",
  async (failure) => {
    const requests: {
      body: RequestInit["body"];
      headers: [string, string][];
    }[] = [];
    const f = fixture({
      fetchUpstream: async (_url, init) => {
        requests.push({
          body: init.body,
          headers: [...new Headers(init.headers)],
        });
        if (requests.length !== 1) return new Response("ok");
        if (failure === "network") throw new Error("secret-network-error");
        return new Response("secret-upstream-error", { status: failure });
      },
    });
    const first = f.register();
    const request = send(first);
    await until(() => f.clock.timers.size === 1);
    const peer = send(f.register("peer", 1, "initial", "peer"), "peer");
    if (failure === 429) await until(() => f.gateway.summary().queued === 1);
    else f.clock.tick(250);
    if (failure === 429) f.clock.tick(5000);
    expect(await (await peer).text()).toBe("ok");
    f.clock.tick(failure === 429 ? 5250 : 1000);
    expect(await (await request).text()).toBe("ok");
    expect(requests).toHaveLength(3);
    expect(requests[0]).toEqual(requests[2]);
    expect(requests[2]?.headers).toContainEqual([
      "x-opencode-session",
      "secret-session",
    ]);
    expect(f.records).toContainEqual(
      expect.objectContaining({
        attempt: 1,
        retryable: true,
        outcome: "retry",
        backoffMs: failure === 429 ? 5000 : 1000,
      }),
    );
    expect(f.gateway.summary()).toMatchObject({
      upstreamAttempts: 3,
      retries: 1,
    });
  },
);

test.each([400, 401, 403, 404, 501, 303])(
  "does not retry %i",
  async (status) => {
    const f = fixture({
      fetchUpstream: async () => new Response("secret-error", { status }),
    });
    const response = await send(f.register());
    expect(response.status).toBe(status === 303 ? 502 : status);
    expect(await response.text()).not.toContain("secret-error");
    expect(f.gateway.summary()).toMatchObject({
      upstreamAttempts: 1,
      retries: 0,
    });
  },
);

test("bounds retry count and retry wait, preserving 429 on exhaustion", async () => {
  const f = fixture({
    fetchUpstream: async () => new Response(null, { status: 429 }),
  });
  const pending = send(f.register());
  await until(() => f.clock.timers.size === 1);
  f.clock.tick(5000);
  await until(
    () =>
      f.gateway.summary().upstreamAttempts === 2 && f.clock.timers.size === 1,
  );
  f.clock.tick(15000);
  expect((await pending).status).toBe(429);
  expect(f.gateway.summary()).toMatchObject({
    upstreamAttempts: 3,
    retries: 2,
    rateLimited: 3,
  });
  expect(f.records.at(-1)?.outcome).toBe("exhausted");

  const over = fixture({
    fetchUpstream: async () =>
      new Response(null, {
        status: 429,
        headers: { "retry-after": "99999" },
      }),
  });
  expect((await send(over.register())).status).toBe(429);
  expect(over.gateway.summary().upstreamAttempts).toBe(1);
});

test("release on execution revocation is immediate and post-commit errors never retry", async () => {
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancellations = 0;
  const f = fixture({
    policy: { concurrency: 1, spacingMs: 0 },
    fetchUpstream: async (_url, init) => {
      if (String(init.body).includes('"model":"peer"'))
        return new Response("peer");
      return new Response(
        new ReadableStream({
          start(controller) {
            source = controller;
            controller.enqueue(new TextEncoder().encode("first SSE frame"));
          },
          cancel() {
            cancellations++;
          },
        }),
      );
    },
  });
  const first = f.register();
  const streamed = await send(first);
  const reader = streamed.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(
    "first SSE frame",
  );
  const peer = send(f.register("peer", 1, "initial", "peer"), "peer");
  await until(() => f.gateway.summary().queued === 1);
  first.revoke();
  first.revoke();
  expect(await (await peer).text()).toBe("peer");
  expect(cancellations).toBe(1);
  expect(f.gateway.summary()).toMatchObject({
    peakConcurrency: 1,
    cancelled: 1,
    retries: 0,
  });

  f.clock.tick(1000);
  const errored = await send(f.register());
  const errorReader = errored.body!.getReader();
  await errorReader.read();
  source!.error(new Error("secret SSE failure"));
  await expect(errorReader.read()).rejects.toThrow();
  expect(f.records.at(-1)?.outcome).toBe("stream_error");
  expect(f.gateway.summary()).toMatchObject({
    upstreamAttempts: 3,
    retries: 0,
  });
});

test.each(["queue", "backoff", "fetch"] as const)(
  "disconnect cancels %s and clears pending timers",
  async (phase) => {
    let upstreamAborted = false;
    const client = new AbortController();
    const f = fixture({
      fetchUpstream: async (_url, init) => {
        if (phase === "fetch")
          return new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => {
              upstreamAborted = true;
              reject(new Error("cancelled"));
            });
          });
        return new Response(null, { status: 500 });
      },
    });
    const registration = f.register();
    if (phase === "queue") {
      const original = send(registration).catch(() => undefined);
      await until(() => f.clock.timers.size === 1);
      const queuedRegistration = f.register("queued");
      const queued = send(queuedRegistration, "main", client.signal).catch(
        () => undefined,
      );
      await until(() => f.gateway.summary().queued === 1);
      client.abort();
      await queued;
      await until(() => f.gateway.summary().cancelled === 1);
      registration.revoke();
      await original;
    } else {
      const pending = send(registration, "main", client.signal).catch(
        () => undefined,
      );
      await until(() =>
        phase === "fetch"
          ? f.gateway.summary().upstreamAttempts === 1
          : f.clock.timers.size === 1,
      );
      client.abort();
      await pending;
      await until(() => f.gateway.summary().cancelled === 1);
      if (phase === "fetch") expect(upstreamAborted).toBe(true);
    }
    expect(f.clock.timers.size).toBe(0);
    expect(f.gateway.summary().retries).toBe(0);
  },
);

test("bucket enforces spacing, burst, refill, concurrent permits and FIFO", async () => {
  const clock = new FakeClock();
  const counts = gatewayCounts();
  const bucket = new ResponsesBucket(
    RESPONSES_POLICY,
    clock,
    counts,
    () => {},
    () => {},
  );
  const signal = new AbortController().signal;
  const starts: number[] = [];
  const admissions = Array.from({ length: 4 }, (_, index) =>
    bucket.acquire(signal).then((permit) => {
      starts.push(index);
      if (permit.outcome !== "admitted") throw new Error(permit.outcome);
      return permit.release;
    }),
  );
  const first = await admissions[0]!;
  clock.tick(249);
  expect(starts).toEqual([0]);
  clock.tick(250);
  await admissions[1];
  clock.tick(999);
  expect(starts).toEqual([0, 1]);
  clock.tick(1000);
  await admissions[2];
  clock.tick(2000);
  expect(starts).toEqual([0, 1, 2]);
  first();
  first();
  await admissions[3];
  expect(starts).toEqual([0, 1, 2, 3]);
  expect(counts.peakConcurrency).toBe(3);
  for (const permit of admissions) (await permit)();
  expect(clock.timers.size).toBe(0);
});

test("bucket bounds waiter count and lifetime and removes cancelled waiters", async () => {
  const clock = new FakeClock();
  const counts = gatewayCounts();
  const bucket = new ResponsesBucket(
    { ...RESPONSES_POLICY, concurrency: 1 },
    clock,
    counts,
    () => {},
    () => {},
  );
  const controller = new AbortController();
  const active = await bucket.acquire(controller.signal);
  const cancelled = new AbortController();
  const waiter = bucket.acquire(cancelled.signal);
  const others = Array.from({ length: 31 }, () =>
    bucket.acquire(controller.signal),
  );
  expect((await bucket.acquire(controller.signal)).outcome).toBe("queue_full");
  cancelled.abort();
  expect((await waiter).outcome).toBe("cancelled");
  const replacement = bucket.acquire(controller.signal);
  clock.tick(60_000);
  for (const pending of [...others, replacement])
    expect((await pending).outcome).toBe("queue_timeout");
  if (active.outcome !== "admitted") throw new Error(active.outcome);
  active.release();
  expect(counts).toMatchObject({
    peakQueueDepth: 32,
    queueTimeout: 32,
    queueFull: 1,
  });
  expect(clock.timers.size).toBe(0);
});

test("Retry-After accepts seconds and HTTP dates and rejects invalid or past values", () => {
  const now = Date.UTC(2026, 0, 1);
  expect(retryAfterMs("5", now)).toBe(5000);
  expect(retryAfterMs("0", now)).toBe(0);
  expect(retryAfterMs(new Date(now + 3000).toUTCString(), now)).toBe(3000);
  expect(retryAfterMs(new Date(now - 1000).toUTCString(), now)).toBeUndefined();
  expect(retryAfterMs("5.5", now)).toBeUndefined();
  expect(retryAfterMs("tomorrow", now)).toBeUndefined();
  expect(retryAfterMs("99999999", now)).toBeGreaterThan(
    RESPONSES_POLICY.retryBudgetMs,
  );
});

const thread = { type: "thread.started", thread_id: "session" };
const streamError = { type: "error", message: "private upstream text" };
const completedTurn = {
  type: "turn.completed",
  usage: {
    input_tokens: 1,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 1,
  },
};
const message = {
  type: "item.completed",
  item: { type: "agent_message", text: "false" },
};

function reduceStream(records: unknown[], outputSchemaRequested = false) {
  let state = createCodexReduction();
  const events = [];
  for (const record of records) {
    const next = reduceCodexEvent(Object.freeze(state), record);
    state = next.state;
    events.push(...next.events);
  }
  return {
    state,
    events,
    result: finishCodexReduction(state, { outputSchemaRequested }),
  };
}

test("Codex recovers across interleaved errors and items", () => {
  const command = { type: "command_execution", status: "in_progress" };
  const stream = reduceStream(
    [
      thread,
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { type: "agent_message", text: "first" },
      },
      streamError,
      { type: "item.started", item: command },
      { type: "item.updated", item: command },
      streamError,
      { type: "item.completed", item: { ...command, status: "completed" } },
      message,
      completedTurn,
    ],
    true,
  );
  expect(stream.result).toMatchObject({
    status: "success",
    session: { id: "session" },
    finalText: "false",
    structuredOutput: false,
  });
  expect(stream.events.map((event) => event.kind)).toEqual([
    "session.started",
    "message",
    "tool.started",
    "tool.finished",
    "message",
    "diagnostic",
    "usage.updated",
  ]);
  expect(stream.events[5]).toMatchObject({
    data: { severity: "warning", code: "CODEX_STREAM_ERROR_RECOVERED" },
  });
  expect(JSON.stringify(stream)).not.toContain(streamError.message);
});

test("Codex only recovers on a valid completion", () => {
  for (const records of [
    [streamError],
    [streamError, streamError],
    [streamError, message],
  ]) {
    const pending = reduceStream([thread, ...records]);
    expect(pending.result.error?.code).toBe("BACKEND_ERROR");
    const recovered = reduceStream([thread, ...records, completedTurn]);
    expect(recovered.result.status).toBe("success");
    expect(
      recovered.events.filter((event) => event.kind === "diagnostic"),
    ).toHaveLength(1);
    const failed = reduceStream([thread, ...records, { type: "turn.failed" }]);
    expect(failed.result.error?.code).toBe("BACKEND_ERROR");
    expect(
      failed.events.slice(1).filter((event) => event.kind === "diagnostic"),
    ).toMatchObject([{ data: { code: "BACKEND_ERROR" } }]);
  }
  expect(reduceStream([thread, message]).result.error?.code).toBe(
    "PROTOCOL_ERROR",
  );
  expect(reduceStream([streamError, completedTurn]).result.error?.code).toBe(
    "PROTOCOL_ERROR",
  );
});

test("Codex protocol errors remain fatal across stream errors", () => {
  for (const invalid of [
    thread,
    { type: "turn.started" },
    { type: "item.completed" },
    { type: "turn.completed" },
    null,
  ]) {
    const stream = reduceStream([
      thread,
      streamError,
      invalid,
      streamError,
      completedTurn,
    ]);
    expect(stream.result.error?.code).toBe("PROTOCOL_ERROR");
    expect(stream.state.terminalUsage).toBeUndefined();
  }
});

test("Codex item errors remain non-fatal without a stream warning", () => {
  const stream = reduceStream([
    thread,
    { type: "item.completed", item: streamError },
    completedTurn,
  ]);
  expect(stream.result.status).toBe("success");
  expect(
    stream.events.filter((event) => event.kind === "diagnostic"),
  ).toMatchObject([{ data: { code: "CODEX_ITEM_ERROR" } }]);
});

test("Codex duplicate failure markers collapse to one backend error", () => {
  const failure = { type: "turn.failed" };
  const duplicates = reduceStream([failure, failure, streamError]);
  expect(duplicates.events).toMatchObject([
    { data: { code: "BACKEND_ERROR" } },
  ]);
  expect(duplicates.result.error?.code).toBe("BACKEND_ERROR");
  let state = createCodexReduction();
  const events = [];
  for (const type of ["error", "turn.failed", "error"]) {
    const result = reduceCodexEvent(state, { type, message: "raw text" });
    state = result.state;
    events.push(...result.events);
  }
  expect(events).toHaveLength(1);
  expect(
    finishCodexReduction(state, { outputSchemaRequested: false }),
  ).toMatchObject({
    error: { code: "BACKEND_ERROR" },
  });
  for (const type of ["turn.completed", "item.completed", "turn.started"]) {
    expect(
      finishCodexReduction(reduceCodexEvent(state, { type }).state, {
        outputSchemaRequested: false,
      }),
    ).toMatchObject({ error: { code: "PROTOCOL_ERROR" } });
  }
  const completed = reduceStream([thread, completedTurn]);
  expect(completed.result.status).toBe("success");
  expect(completed.state.protocolError).toBe(false);
  expect(completed.state.terminalUsage).toBeDefined();
  for (const late of [
    streamError,
    { type: "turn.failed" },
    message,
    completedTurn,
  ]) {
    expect(reduceCodexEvent(completed.state, late).state.protocolError).toBe(
      true,
    );
  }
});

test.each(["single", "dual"] as const)(
  "gateway returns local 503 for %s-route full and expired queues",
  async (mode) => {
    const f = fixture({
      policy: { concurrency: 1, queueCapacity: 1, queueWaitMs: 100 },
      // A single-route full queue must reject even when parsing would overrun
      // the body budget. The dual-route case gets as far as bucket admission.
      maxBufferedRequestBytes:
        mode === "single"
          ? 2 *
            Buffer.byteLength(
              JSON.stringify({ model: "main", input: "secret-prompt" }),
            )
          : undefined,
      fetchUpstream: async (_url, init) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    });
    const active = f.register("active");
    const inflight = send(active).catch(() => undefined);
    await until(() => f.gateway.summary().upstreamAttempts === 1);

    const waiter = send(f.register("waiter"));
    await until(() => f.gateway.summary().queued === 1);
    const full = await send(
      mode === "single" ? f.register("full") : registerDual(f, "full"),
    );
    expect(full.status).toBe(503);
    expect(await full.json()).toEqual({
      error: { message: "Responses gateway: queue_full" },
    });
    f.clock.tick(100);
    const timedOut = await waiter;
    expect(timedOut.status).toBe(503);
    expect(await timedOut.json()).toEqual({
      error: { message: "Responses gateway: queue_timeout" },
    });
    expect(f.gateway.summary()).toMatchObject({
      upstreamAttempts: 1,
      retries: 0,
      queueFull: 1,
      queueTimeout: 1,
      bodyBudgetRejected: 0,
    });
    expect(f.records).toMatchObject([
      {
        stageId: "full",
        status: 503,
        attempt: 1,
        retryable: false,
        outcome: "queue_full",
        queueWaitMs: 0,
      },
      {
        stageId: "waiter",
        status: 503,
        attempt: 1,
        retryable: false,
        outcome: "queue_timeout",
        queueWaitMs: 100,
      },
    ]);
    active.revoke();
    await inflight;
    expect(f.clock.timers.size).toBe(0);
  },
);

test("a retry queued behind another execution's cooldown can exhaust its remaining budget", async () => {
  let calls = 0;
  const f = fixture({
    policy: { retryBudgetMs: 1500 },
    fetchUpstream: async () =>
      ++calls === 1
        ? new Response(null, { status: 500 })
        : new Response(null, { status: 429, headers: { "retry-after": "10" } }),
  });
  const retrying = send(f.register("retrying"));
  await until(() => f.clock.timers.size === 1);
  f.clock.tick(250);
  const limited = await send(f.register("limited"));
  expect(limited.status).toBe(429);
  await limited.text();
  f.clock.tick(1000);
  await until(() => f.gateway.summary().queued === 1);
  f.clock.tick(1500);
  const exhausted = await retrying;
  expect(exhausted.status).toBe(500);
  expect(await exhausted.json()).toEqual({
    error: { message: "Responses upstream rejected the request" },
  });
  expect(f.records.at(-1)).toMatchObject({
    stageId: "retrying",
    attempt: 2,
    status: 500,
    outcome: "exhausted",
    queueWaitMs: 500,
    cooldownWaitMs: 500,
    retryable: true,
  });
  expect(f.gateway.summary()).toMatchObject({
    upstreamAttempts: 2,
    retries: 0,
    queueTimeout: 0,
  });
  expect(f.clock.timers.size).toBe(0);
});

test("the shared body budget limits dual-route waiters and releases storage on cancellation", async () => {
  const requestText = '{ "model": "main", "input": "multibyte é漢" }';
  const expectedBytes = new TextEncoder().encode(requestText);
  const f = fixture({
    maxBufferedRequestBytes: expectedBytes.byteLength,
    policy: { concurrency: 1, spacingMs: 0 },
    fetchUpstream: async (_url, init) => {
      const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
      expect([...bytes]).toEqual([...expectedBytes]);
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new Uint8Array([65]));
          },
        }),
      );
    },
  });
  function post(execution: ResponsesGatewayExecution) {
    return fetch(execution.baseUrl + "/responses", {
      method: "POST",
      headers: { authorization: "Bearer " + execution.token },
      body: expectedBytes,
    });
  }

  const active = registerDual(f);
  const live = (await post(active)).body!.getReader();
  expect((await live.read()).value).toEqual(new Uint8Array([65]));

  const waiter = registerDual(f);
  const waiting = post(waiter);
  await until(() => f.gateway.summary().queued === 1);
  const overBudget = await post(registerDual(f));
  expect(overBudget.status).toBe(503);
  expect(await overBudget.json()).toEqual({
    error: { message: "Responses gateway request buffer is full" },
  });
  expect(f.gateway.summary()).toMatchObject({
    bodyBudgetRejected: 1,
    queueFull: 0,
    upstreamAttempts: 1,
  });
  waiter.revoke();
  expect((await waiting).status).toBe(499);
  const next = post(registerDual(f));
  await until(() => f.gateway.summary().queued === 2);
  active.revoke();
  await live.read().catch(() => undefined);
  const nextStream = (await next).body!.getReader();
  expect((await nextStream.read()).value).toEqual(new Uint8Array([65]));
  await nextStream.cancel();
  expect(f.gateway.summary()).toMatchObject({
    upstreamAttempts: 2,
    retries: 0,
  });
});
