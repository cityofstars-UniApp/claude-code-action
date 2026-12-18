import { randomBytes } from "node:crypto";
import type { Flow } from "./agent-caller-paths";
import {
  authorized,
  interactivePageResponse,
  launchBrowser,
} from "./interactive-variable-config";

export interface RolloutSelection {
  repositories: string[];
  flows: Flow[];
}

type State = RolloutSelection & { write: boolean; mode: string };

export function validateSelection(
  value: unknown,
  state: State,
): RolloutSelection {
  const selection = value as Partial<RolloutSelection> | null;
  if (
    !Array.isArray(selection?.repositories) ||
    !selection.repositories.length ||
    !selection.repositories.every((repo) => state.repositories.includes(repo))
  ) {
    throw new Error("Select at least one available repository.");
  }
  if (
    !Array.isArray(selection.flows) ||
    !selection.flows.length ||
    !selection.flows.every((flow) => state.flows.includes(flow))
  ) {
    throw new Error("Select at least one available flow.");
  }
  return {
    repositories: [...new Set(selection.repositories)],
    flows: [...new Set(selection.flows)],
  };
}

export function renderSelection(
  html: string,
  state: State,
  token: string,
): string {
  const data = JSON.stringify({ ...state, token }).replaceAll("<", "\\u003c");
  return html.replace("__STATE__", () => data);
}

export async function selectInBrowser(
  state: State,
  open: boolean,
): Promise<RolloutSelection | undefined> {
  const token = randomBytes(32).toString("hex");
  const template = await Bun.file(
    import.meta.dir + "/interactive-agent-rollout.html",
  ).text();
  const html = renderSelection(template, state, token);
  const { promise, resolve, reject } = Promise.withResolvers<
    RolloutSelection | undefined
  >();
  let finished = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 512 * 1024,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/session/" + token)
        return interactivePageResponse(html);
      if (
        request.method !== "POST" ||
        (path !== "/select" && path !== "/cancel")
      ) {
        return new Response(null, { status: 404 });
      }
      if (!authorized(request, token))
        return new Response(null, { status: 403 });
      try {
        const selection =
          path === "/select"
            ? validateSelection(await request.json(), state)
            : undefined;
        if (finished)
          return Response.json(
            { error: "Selection already submitted." },
            { status: 409 },
          );
        finished = true;
        setTimeout(() => resolve(selection), 100);
        return Response.json({
          message: selection
            ? "Selection submitted. See the terminal for results."
            : "Cancelled.",
        });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 400 },
        );
      }
    },
  });
  const url = new URL("session/" + token, server.url).href;
  console.log("Open the local selection page at " + url);
  if (open) launchBrowser(url);
  const timeout = setTimeout(
    () => reject(new Error("Interactive selection timed out.")),
    30 * 60_000,
  );
  try {
    return await promise;
  } finally {
    clearTimeout(timeout);
    await server.stop(true);
  }
}
