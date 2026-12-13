import type { BackendEvent, JsonValue } from "../../contracts";

export const FAKE_WORKSPACE_SERVER_ID = "fake-workspace";
export const FAKE_RESULT_SERVER_ID = "fake-result";
export const FAKE_SLEEP_SERVER_ID = "fake-sleep";

export function fakeToolStarted(
  tool: string,
  serverId: string,
  input?: Readonly<Record<string, unknown>>,
): BackendEvent {
  return {
    kind: "tool.started",
    data: {
      tool,
      serverId,
      ...(input === undefined
        ? {}
        : { input: JSON.parse(JSON.stringify(input)) as JsonValue }),
    },
  };
}

export function fakeToolFinished(input: {
  readonly tool: string;
  readonly serverId: string;
  readonly status: "success" | "failure" | "unknown";
  readonly error?: string;
}): BackendEvent {
  return {
    kind: "tool.finished",
    data: {
      tool: input.tool,
      serverId: input.serverId,
      status: input.status,
      ...(input.error === undefined ? {} : { error: input.error }),
    },
  };
}
