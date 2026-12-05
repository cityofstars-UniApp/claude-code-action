import { randomBytes, timingSafeEqual } from "node:crypto";

export interface ResponsesRoute {
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly sessionHeader?: "opencode";
}

interface GatewayOptions {
  readonly routes: readonly ResponsesRoute[];
  readonly signal: AbortSignal;
  readonly fetchUpstream?: (url: URL, init: RequestInit) => Promise<Response>;
  readonly onRequest?: (info: {
    model: string;
    host: string;
    method: "POST";
    path: "/v1/responses";
    status: number;
    ok: boolean;
  }) => void;
}

export interface ResponsesGateway {
  readonly baseUrl: string;
  readonly token: string;
  stop(): Promise<void>;
}

const RESPONSES_PATH = "/v1/responses";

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

export function startResponsesGateway({
  routes,
  signal,
  fetchUpstream = fetch,
  onRequest,
}: GatewayOptions): ResponsesGateway {
  if (
    routes.length === 0 ||
    routes.length > 2 ||
    new Set(routes.map(({ model }) => model)).size !== routes.length
  ) {
    throw new Error("Responses gateway needs one or two distinct models");
  }
  const upstreams = new Map(
    routes.map(({ model, baseUrl, apiKey, sessionHeader }) => {
      if (!model.trim() || !/^[!-~]+$/.test(apiKey)) {
        throw new Error("Responses gateway route requires a model and API key");
      }
      return [
        model,
        { endpoint: responsesEndpoint(baseUrl), apiKey, sessionHeader },
      ];
    }),
  );

  signal.throwIfAborted();
  const shutdown = new AbortController();
  const token = randomBytes(32).toString("hex");
  const expectedAuth = Buffer.from(`Bearer ${token}`);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname !== RESPONSES_PATH || url.search) {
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

      let body: string;
      let model: unknown;
      try {
        body = await request.text();
        model = JSON.parse(body)?.model;
      } catch {
        return gatewayError(400, "Invalid Responses request JSON");
      }
      const route =
        typeof model === "string" ? upstreams.get(model) : undefined;
      if (typeof model !== "string" || route === undefined) {
        return gatewayError(400, "Unknown gateway model");
      }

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

      const upstreamSignal = AbortSignal.any([request.signal, shutdown.signal]);
      const observe = (status: number) => {
        onRequest?.({
          model,
          host: route.endpoint.hostname,
          method: "POST",
          path: RESPONSES_PATH,
          status,
          ok: status >= 200 && status < 300,
        });
      };
      server.timeout(request, 0);
      let upstream: Response;
      try {
        upstream = await fetchUpstream(route.endpoint, {
          method: "POST",
          redirect: "manual",
          signal: upstreamSignal,
          headers,
          body,
        });
      } catch {
        observe(502);
        return gatewayError(502, "Responses upstream unavailable");
      }
      observe(upstream.status);
      if (!upstream.ok) {
        // Upstream error bodies can echo request content or credentials.
        void upstream.body?.cancel().catch(() => {});
        if (upstream.status >= 300 && upstream.status < 400) {
          return gatewayError(502, "Responses upstream redirects are disabled");
        }
        return gatewayError(
          upstream.status,
          "Responses upstream rejected the request",
        );
      }

      const responseHeaders = new Headers({ "cache-control": "no-store" });
      const contentType = upstream.headers.get("content-type");
      if (contentType) responseHeaders.set("content-type", contentType);
      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    },
  });

  let stopped: Promise<void> | undefined;
  const stop = () => {
    signal.removeEventListener("abort", abort);
    shutdown.abort();
    return (stopped ??= server.stop(true));
  };
  const abort = () => void stop().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });

  return { baseUrl: `${server.url.origin}/v1`, token, stop };
}
