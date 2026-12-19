import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  MAX_BUFFERED_RESPONSES_BYTES,
  MAX_RESPONSES_BODY_BYTES,
  ResponsesBodyBudget,
  ResponsesBodyError,
} from "./responses-body";
import {
  gatewayClock,
  gatewayCounts,
  RESPONSES_POLICY,
  ResponsesBucket,
  retryAfterMs,
  waitForRetry,
  type GatewayClock,
  type ResponsesPolicy,
} from "./responses-limiter";

export interface ResponsesRoute {
  readonly role: "main" | "subagent";
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly sessionHeader?: "opencode";
}

type UpstreamRoute = ResponsesRoute & { endpoint: URL; bucketKey: string };

export interface GatewayAttemptDiagnostic {
  readonly stageId?: string;
  readonly agentName?: string;
  readonly attemptIndex: number;
  readonly turnKind: "initial" | "resume";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly queueWaitMs: number;
  readonly cooldownWaitMs: number;
  readonly backoffMs: number;
  readonly retryable: boolean;
  readonly outcome:
    | "success"
    | "retry"
    | "exhausted"
    | "cancelled"
    | "rejected"
    | "queue_full"
    | "queue_timeout"
    | "stream_error";
}

export interface GatewayRequestDiagnostic extends GatewayAttemptDiagnostic {
  readonly role: ResponsesRoute["role"];
  readonly provider: string;
  readonly model: string;
  readonly host: string;
  readonly method: "POST";
  readonly path: string;
  readonly status: number;
}

export interface GatewayExecutionOptions {
  readonly routes: readonly ResponsesRoute[];
  readonly signal: AbortSignal;
  readonly stageId?: string;
  readonly agentName?: string;
  readonly attemptIndex: number;
  readonly turnKind: "initial" | "resume";
  readonly onRequest?: (info: GatewayRequestDiagnostic) => void;
}

interface GatewayOptions {
  readonly signal: AbortSignal;
  readonly fetchUpstream?: (url: URL, init: RequestInit) => Promise<Response>;
  readonly clock?: GatewayClock;
  readonly random?: () => number;
  readonly policy?: Partial<ResponsesPolicy>;
  readonly maxBufferedRequestBytes?: number;
}

export interface ResponsesGatewayExecution {
  readonly baseUrl: string;
  readonly token: string;
  revoke(): void;
}

export type GatewaySummary = ReturnType<typeof gatewayCounts> & {
  readonly buckets: readonly {
    provider: string;
    origin: string;
    path: string;
  }[];
  readonly omittedBuckets: number;
};

export interface ResponsesGateway {
  register(options: GatewayExecutionOptions): ResponsesGatewayExecution;
  summary(): GatewaySummary;
  stop(): Promise<void>;
}

export function responsesEndpoint(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("Invalid Responses upstream URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new Error("Responses upstream requires a clean HTTPS base URL");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/responses`;
  return url;
}

function gatewayError(status: number, message: string): Response {
  return Response.json({ error: { message } }, { status });
}

function finalFailure(status: number): Response {
  if (status >= 300 && status < 400) {
    return gatewayError(502, "Responses upstream redirects are disabled");
  }
  return gatewayError(status, "Responses upstream rejected the request");
}

function forwardResponse(
  upstream: Response,
  signal: AbortSignal,
  finish: (outcome: GatewayAttemptDiagnostic["outcome"]) => void,
): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  if (!upstream.body) {
    finish("success");
    return new Response(null, { status: upstream.status, headers });
  }
  const reader = upstream.body.getReader();
  let done = false;
  let abort: () => void;
  const end = (outcome: GatewayAttemptDiagnostic["outcome"]) => {
    if (done) return;
    done = true;
    signal.removeEventListener("abort", abort);
    if (outcome !== "success") void reader.cancel().catch(() => {});
    finish(outcome);
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        abort = () => {
          end("cancelled");
          controller.error(new Error("Responses stream cancelled"));
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (done) return;
          if (chunk.done) {
            end("success");
            controller.close();
          } else {
            controller.enqueue(chunk.value);
          }
        } catch {
          if (done) return;
          end("stream_error");
          controller.error(new Error("Responses upstream stream failed"));
        }
      },
      cancel() {
        end("cancelled");
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: upstream.status, headers });
}

function recordAttempt(
  execution: GatewayExecutionOptions,
  route: UpstreamRoute,
  record: Omit<
    GatewayAttemptDiagnostic,
    "stageId" | "agentName" | "attemptIndex" | "turnKind"
  > & { status: number },
): void {
  const { stageId, agentName, attemptIndex, turnKind, onRequest } = execution;
  onRequest?.({
    stageId,
    agentName,
    attemptIndex,
    turnKind,
    role: route.role,
    provider: route.provider,
    model: route.model,
    host: route.endpoint.hostname,
    method: "POST",
    path: "/v1/responses",
    ...record,
  });
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export function startResponsesGateway({
  signal,
  fetchUpstream = fetch,
  clock = gatewayClock,
  random = Math.random,
  policy: overrides,
  maxBufferedRequestBytes = MAX_BUFFERED_RESPONSES_BYTES,
}: GatewayOptions): ResponsesGateway {
  signal.throwIfAborted();
  const policy = { ...RESPONSES_POLICY, ...overrides };
  const shutdown = new AbortController();
  const token = randomBytes(32).toString("hex");
  const expectedAuth = Buffer.from(`Bearer ${token}`);
  const totals = gatewayCounts();
  const bodyBudget = new ResponsesBodyBudget(maxBufferedRequestBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let active = 0;
  let queued = 0;
  const buckets = new Map<
    string,
    {
      bucket: ResponsesBucket;
      counts: ReturnType<typeof gatewayCounts>;
      identity: GatewaySummary["buckets"][number];
    }
  >();
  const routesFor = (routes: readonly ResponsesRoute[]) => {
    if (
      routes.length === 0 ||
      routes.length > 2 ||
      new Set(routes.map(({ model }) => model)).size !== routes.length
    ) {
      throw new Error("Responses gateway needs one or two distinct models");
    }
    return new Map<string, UpstreamRoute>(
      routes.map((route) => {
        if (!route.model.trim() || !/^[!-~]+$/.test(route.apiKey)) {
          throw new Error(
            "Responses gateway route requires a model and API key",
          );
        }
        const endpoint = responsesEndpoint(route.baseUrl);
        const bucketKey = JSON.stringify([
          route.provider,
          endpoint.origin,
          endpoint.pathname,
        ]);
        return [route.model, { ...route, endpoint, bucketKey }];
      }),
    );
  };
  const executions = new Map<
    string,
    {
      routes: ReturnType<typeof routesFor>;
      knownRoute?: UpstreamRoute;
      options: GatewayExecutionOptions;
      signal: AbortSignal;
      revoke: () => void;
    }
  >();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: MAX_RESPONSES_BODY_BYTES,
    async fetch(request, server) {
      const url = new URL(request.url);
      const execution = executions.get(url.pathname);
      if (!execution || url.search) {
        return gatewayError(404, "Unknown gateway endpoint");
      }
      if (request.method !== "POST") {
        return gatewayError(405, "Responses requires POST");
      }
      const auth = Buffer.from(request.headers.get("authorization") ?? "");
      if (
        auth.length !== expectedAuth.length ||
        !timingSafeEqual(auth, expectedAuth)
      ) {
        return gatewayError(401, "Invalid gateway credential");
      }
      const requestSignal = AbortSignal.any([request.signal, execution.signal]);
      server.timeout(request, 0);

      const known = execution.knownRoute;
      const knownBucket = known && buckets.get(known.bucketKey);
      if (known && knownBucket?.bucket.wouldRejectBeforeReading()) {
        knownBucket.counts.logicalRequests++;
        knownBucket.counts.queueFull++;
        recordAttempt(execution.options, known, {
          status: 503,
          attempt: 1,
          maxAttempts: policy.maxAttempts,
          outcome: "queue_full",
          queueWaitMs: 0,
          cooldownWaitMs: 0,
          backoffMs: 0,
          retryable: false,
        });
        return gatewayError(503, "Responses gateway: queue_full");
      }

      let buffered: Awaited<ReturnType<ResponsesBodyBudget["read"]>>;
      try {
        buffered = await bodyBudget.read(request, requestSignal);
      } catch (error) {
        if (requestSignal.aborted)
          return gatewayError(499, "Responses request cancelled");
        if (error instanceof ResponsesBodyError) {
          if (error.status === 503) totals.bodyBudgetRejected++;
          return gatewayError(error.status, error.message);
        }
        return gatewayError(400, "Invalid Responses request body");
      }
      try {
        let model: unknown;
        try {
          model = JSON.parse(decoder.decode(buffered.bytes))?.model;
        } catch {
          return gatewayError(400, "Invalid Responses request JSON");
        }
        const route =
          typeof model === "string" ? execution.routes.get(model) : undefined;
        if (!route) return gatewayError(400, "Unknown gateway model");
        return await forwardRequest(
          route,
          execution.options,
          request,
          requestSignal,
          buffered.bytes,
        );
      } finally {
        buffered.release();
      }
    },
  });

  async function forwardRequest(
    route: UpstreamRoute,
    execution: GatewayExecutionOptions,
    request: Request,
    requestSignal: AbortSignal,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<Response> {
    const headers = new Headers({
      authorization: `Bearer ${route.apiKey}`,
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    });
    if (route.sessionHeader === "opencode") {
      const sessionId = request.headers.get("session-id");
      if (!sessionId || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(sessionId)) {
        return gatewayError(
          400,
          "OpenCode Go requires a valid Codex session ID",
        );
      }
      headers.set("x-opencode-session", sessionId);
      headers.set("user-agent", "claude-code-action-codex-gateway/1.0");
    }

    const { endpoint, provider } = route;
    const identity = {
      provider,
      origin: endpoint.origin,
      path: endpoint.pathname,
    };
    let entry = buckets.get(route.bucketKey);
    if (entry === undefined) {
      const counts = gatewayCounts();
      const bucket = new ResponsesBucket(
        policy,
        clock,
        counts,
        (change) => {
          active += change;
          totals.peakConcurrency = Math.max(totals.peakConcurrency, active);
        },
        (change) => {
          queued += change;
          totals.peakQueueDepth = Math.max(totals.peakQueueDepth, queued);
        },
      );
      entry = { bucket, counts, identity };
      buckets.set(route.bucketKey, entry);
    }
    const { bucket, counts } = entry;
    counts.logicalRequests++;
    let budget = policy.retryBudgetMs;
    let lastStatus = 502;
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      const admission = await bucket.acquire(
        requestSignal,
        attempt === 1 ? Infinity : budget,
      );
      const { queueWaitMs, cooldownWaitMs } = admission;
      if (attempt > 1) budget -= cooldownWaitMs;
      const observe = (
        status: number,
        outcome: GatewayAttemptDiagnostic["outcome"],
        retryable = false,
        backoffMs = 0,
      ) => {
        if (outcome === "cancelled") counts.cancelled++;
        recordAttempt(execution, route, {
          status,
          attempt,
          maxAttempts: policy.maxAttempts,
          queueWaitMs,
          cooldownWaitMs,
          backoffMs,
          retryable,
          outcome,
        });
      };
      if (admission.outcome !== "admitted") {
        const outcome = admission.outcome;
        if (outcome === "exhausted") {
          observe(lastStatus, outcome, true);
          return finalFailure(lastStatus);
        }
        const status = outcome === "cancelled" ? 499 : 503;
        observe(status, outcome);
        return gatewayError(status, `Responses gateway: ${outcome}`);
      }

      const { release } = admission;
      if (requestSignal.aborted) {
        release();
        observe(499, "cancelled");
        return gatewayError(499, "Responses request cancelled");
      }
      counts.upstreamAttempts++;
      if (attempt > 1) counts.retries++;
      let upstream: Response | undefined;
      try {
        upstream = await fetchUpstream(endpoint, {
          method: "POST",
          redirect: "manual",
          signal: requestSignal,
          headers,
          body,
        });
      } catch {
        if (!requestSignal.aborted) counts.networkFailures++;
      }
      if (requestSignal.aborted) {
        void upstream?.body?.cancel().catch(() => {});
        release();
        observe(upstream?.status ?? 499, "cancelled");
        return gatewayError(499, "Responses request cancelled");
      }
      if (upstream?.ok) {
        return forwardResponse(upstream, requestSignal, (outcome) => {
          release();
          observe(upstream.status, outcome);
        });
      }
      void upstream?.body?.cancel().catch(() => {});
      lastStatus = upstream?.status ?? 502;
      if (upstream && lastStatus >= 500) counts.upstream5xx++;
      const rateLimited = lastStatus === 429;
      const retryable = RETRYABLE.has(lastStatus);
      let delay = 0;
      if (retryable) {
        const base = rateLimited
          ? policy.rateLimitBaseMs
          : policy.transientBaseMs;
        const cap = rateLimited ? policy.rateLimitCapMs : policy.transientCapMs;
        const computed = Math.min(
          cap,
          Math.ceil(base * 2 ** (attempt - 1) * (1 + random())),
        );
        delay = rateLimited
          ? (retryAfterMs(
              upstream?.headers.get("retry-after") ?? null,
              clock.wallNow(),
            ) ?? computed)
          : computed;
        if (rateLimited) {
          counts.rateLimited++;
          bucket.coolDown(Math.min(delay, policy.retryBudgetMs));
        }
      }
      release();
      if (!retryable || attempt === policy.maxAttempts || delay > budget) {
        observe(lastStatus, retryable ? "exhausted" : "rejected", retryable);
        return finalFailure(lastStatus);
      }
      try {
        await waitForRetry(clock, delay, requestSignal);
      } catch {
        observe(lastStatus, "cancelled", true, delay);
        return gatewayError(499, "Responses request cancelled");
      }
      observe(lastStatus, "retry", true, delay);
      budget -= delay;
    }
    return finalFailure(lastStatus);
  }

  let stopped: Promise<void> | undefined;
  const stop = () => {
    signal.removeEventListener("abort", abort);
    shutdown.abort();
    for (const execution of executions.values()) execution.revoke();
    return (stopped ??= server.stop(true));
  };
  const abort = () => void stop().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });

  return {
    register(options) {
      shutdown.signal.throwIfAborted();
      options.signal.throwIfAborted();
      const routes = routesFor(options.routes);
      const path = `/nodes/${randomBytes(16).toString("hex")}/v1`;
      const endpoint = `${path}/responses`;
      const controller = new AbortController();
      const revoke = () => {
        executions.delete(endpoint);
        options.signal.removeEventListener("abort", revoke);
        controller.abort();
      };
      executions.set(endpoint, {
        routes,
        knownRoute:
          routes.size === 1 ? routes.values().next().value : undefined,
        options,
        signal: controller.signal,
        revoke,
      });
      options.signal.addEventListener("abort", revoke, { once: true });
      return { baseUrl: `${server.url.origin}${path}`, token, revoke };
    },
    summary() {
      const counts = { ...totals };
      const identities: GatewaySummary["buckets"][number][] = [];
      for (const entry of buckets.values()) {
        if (identities.length < 32) identities.push(entry.identity);
        for (const [name, value] of Object.entries(entry.counts) as [
          keyof typeof counts,
          number,
        ][]) {
          if (name === "peakConcurrency" || name === "peakQueueDepth") continue;
          if (name === "longestQueueWaitMs")
            counts[name] = Math.max(counts[name], value);
          else counts[name] += value;
        }
      }
      return {
        ...counts,
        buckets: identities,
        omittedBuckets: buckets.size - identities.length,
      };
    },
    stop,
  };
}
