import { randomBytes, timingSafeEqual } from "node:crypto";

export const CLAUDE_SUBAGENT_MODEL = "deepseek-v4.1-flash";
const ALLIN = "https://allincode.top";
const OPENCODE = "https://opencode.ai/inference/go/anthropic";
const MESSAGES = "/v1/messages";

const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const keyPattern = /^[!-~]{1,2048}$/;
const auth = (key: string) => `Bearer ${key}`;

export interface ClaudeGatewayOptions {
  mainModel: string;
  mainKey: string;
  subagentKey: string;
  signal: AbortSignal;
  fetchUpstream?: (url: URL, init: RequestInit) => Promise<Response>;
  onRequest?: (info: { model: string; host: string; status: number }) => void;
}

export function isClaudeGatewayMainModel(value: string): boolean {
  return modelPattern.test(value) && value !== CLAUDE_SUBAGENT_MODEL;
}

export function startClaudeMessagesGateway({
  mainModel,
  mainKey,
  subagentKey,
  signal,
  fetchUpstream = fetch,
  onRequest,
}: ClaudeGatewayOptions) {
  if (!isClaudeGatewayMainModel(mainModel)) {
    throw new Error("Claude gateway needs a valid and distinct main model ID");
  }
  if (!keyPattern.test(mainKey) || !keyPattern.test(subagentKey)) {
    throw new Error("Claude gateway needs both upstream API keys");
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
      if (model !== mainModel && model !== CLAUDE_SUBAGENT_MODEL) {
        return error(400, "Unknown gateway model");
      }
      const subagent = model === CLAUDE_SUBAGENT_MODEL;
      const target = new URL(
        `${subagent ? OPENCODE : ALLIN}${pathname}${search}`,
      );
      const headers = new Headers({
        authorization: auth(subagent ? subagentKey : mainKey),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      });
      for (const name of ["anthropic-version", "anthropic-beta"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
      if (subagent) {
        headers.set("x-opencode-session", sessionId);
        headers.set("user-agent", "claude-code-action-messages-gateway/1.0");
      }

      server.timeout(request, 0);
      let response: Response;
      const observe = (status: number) =>
        onRequest?.({ model, host: target.hostname, status });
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
