import { randomBytes, timingSafeEqual } from "node:crypto";

const MESSAGES = "/v1/messages";
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$/;
const keyPattern = /^[!-~]{1,2048}$/;
const auth = (key: string) => `Bearer ${key}`;

export interface ClaudeGatewayRoute {
  model: string;
  baseUrl: string;
  apiKey: string;
  sessionHeader?: "opencode";
}

export interface ClaudeGatewayOptions {
  routes: readonly ClaudeGatewayRoute[];
  signal: AbortSignal;
  fetchUpstream?: (url: URL, init: RequestInit) => Promise<Response>;
  onRequest?: (info: {
    model: string;
    host: string;
    method: "POST";
    path: string;
    status: number;
    ok: boolean;
  }) => void;
}

function validateRoute(route: ClaudeGatewayRoute): URL {
  if (!modelPattern.test(route.model)) {
    throw new Error("Claude gateway route has an invalid model ID");
  }
  if (!keyPattern.test(route.apiKey)) {
    throw new Error("Claude gateway route needs a valid API key");
  }
  if (route.sessionHeader !== undefined && route.sessionHeader !== "opencode") {
    throw new Error("Claude gateway route has an unsupported session header");
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(route.baseUrl);
  } catch {
    throw new Error("Claude gateway route needs a valid HTTPS base URL");
  }
  if (
    baseUrl.protocol !== "https:" ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error("Claude gateway route needs a clean HTTPS base URL");
  }
  return baseUrl;
}

export function startClaudeMessagesGateway({
  routes,
  signal,
  fetchUpstream = fetch,
  onRequest,
}: ClaudeGatewayOptions) {
  if (routes.length === 0 || routes.length > 2) {
    throw new Error("Claude gateway needs one or two model routes");
  }
  const routeMap = new Map<
    string,
    { route: ClaudeGatewayRoute; baseUrl: URL }
  >();
  for (const route of routes) {
    const baseUrl = validateRoute(route);
    if (routeMap.has(route.model)) {
      throw new Error("Claude gateway routes repeat a model ID");
    }
    routeMap.set(route.model, { route, baseUrl });
  }
  signal.throwIfAborted();
  const shutdown = new AbortController();
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(auth(token));
  const sessionId = `ses_${randomBytes(16).toString("hex")}`;

  const error = (status: number, message: string) =>
    Response.json(
      { type: "error", error: { type: "api_error", message } },
      { status },
    );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(request, server) {
      const { pathname, search } = new URL(request.url);
      if (
        (pathname !== MESSAGES && pathname !== `${MESSAGES}/count_tokens`) ||
        (search !== "" && search !== "?beta=true")
      ) {
        return error(404, "Unknown Messages gateway endpoint");
      }
      if (request.method !== "POST")
        return error(405, "Messages requires POST");
      const supplied = Buffer.from(request.headers.get("authorization") ?? "");
      if (
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected)
      ) {
        return error(401, "Invalid gateway credential");
      }
      let payload: string;
      let model: unknown;
      try {
        payload = await request.text();
        model = JSON.parse(payload)?.model;
      } catch {
        return error(400, "Invalid Messages request JSON");
      }
      if (typeof model !== "string" || !routeMap.has(model)) {
        return error(400, "Unknown gateway model");
      }
      const selected = routeMap.get(model)!;
      const target = new URL(
        `${selected.baseUrl.origin}${selected.baseUrl.pathname.replace(/\/$/, "")}${pathname}${search}`,
      );
      const headers = new Headers({
        authorization: auth(selected.route.apiKey),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      });
      for (const name of ["anthropic-version", "anthropic-beta"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
      if (selected.route.sessionHeader === "opencode") {
        headers.set("x-opencode-session", sessionId);
        headers.set("user-agent", "claude-code-action-messages-gateway/1.0");
      }

      server.timeout(request, 0);
      let response: Response;
      const observe = (status: number) =>
        onRequest?.({
          model,
          host: target.hostname,
          method: "POST",
          path: pathname,
          status,
          ok: status >= 200 && status < 300,
        });
      try {
        response = await fetchUpstream(target, {
          method: "POST",
          redirect: "manual",
          headers,
          body: payload,
          signal: AbortSignal.any([request.signal, shutdown.signal]),
        });
      } catch {
        observe(502);
        return error(502, "Messages upstream unavailable");
      }
      observe(response.status);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return response.status >= 300 && response.status < 400
          ? error(502, "Messages upstream redirects are disabled")
          : error(response.status, "Messages upstream rejected the request");
      }
      const responseHeaders = new Headers({ "cache-control": "no-store" });
      const type = response.headers.get("content-type");
      if (type) responseHeaders.set("content-type", type);
      return new Response(response.body, {
        status: response.status,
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

  return { baseUrl: server.url.origin, token, stop };
}
