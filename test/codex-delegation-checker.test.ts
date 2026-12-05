import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkCodexDelegationArtifacts } from "../scripts/check-codex-delegation";

const roots: string[] = [];
const main = "allin-ai/gpt-6.2-sol";
const sub = "opencode/deepseek-v4.1-flash";

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(
  overrides: {
    gateway?: unknown[];
    delegation?: unknown;
    finalText?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "codex-delegation-check-"));
  roots.push(root);
  const gateway = overrides.gateway ?? [
    {
      seq: 1,
      backend: "codex",
      role: "main",
      provider: "allin-ai",
      model: "gpt-6.2-sol",
      host: "allincode.top",
      method: "POST",
      path: "/v1/responses",
      status: 200,
      ok: true,
    },
    {
      seq: 2,
      backend: "codex",
      role: "subagent",
      provider: "opencode",
      model: "deepseek-v4.1-flash",
      host: "opencode.ai",
      method: "POST",
      path: "/v1/responses",
      status: 200,
      ok: true,
    },
  ];
  writeFileSync(
    join(root, "summary.md"),
    [
      "# Agent diagnostics",
      "- Status: success",
      "- Backend: codex",
      "- Route: gateway",
      "- Model (main): " + main,
      "- Model (subagent): " + sub,
    ].join("\n"),
  );
  writeFileSync(
    join(root, "gateway.jsonl"),
    gateway.map((record) => JSON.stringify(record)).join("\n") + "\n",
  );
  writeFileSync(
    join(root, "delegation.json"),
    JSON.stringify(
      overrides.delegation ?? {
        schemaVersion: 1,
        spawnCalls: [
          {
            seq: 1,
            callId: "call-1",
            senderThreadId: "thread-main",
            receiverThreadIds: ["thread-child"],
            receiverAgents: ["child"],
            status: "completed",
          },
        ],
        childCompletions: [{ threadId: "thread-child", status: "completed" }],
        markers: { parentMain: true, parentSubagent: true },
      },
    ),
  );
  writeFileSync(join(root, "events.jsonl"), "{}\n");
  writeFileSync(
    join(root, "result.json"),
    JSON.stringify({
      status: "success",
      finalText:
        overrides.finalText ?? "CODEX_MAIN_PROBE_A CODEX_SUBAGENT_PROBE_B",
    }),
  );
  writeFileSync(join(root, "host.log"), "");
  writeFileSync(
    join(root, "native.jsonl"),
    JSON.stringify({
      type: "item.completed",
      item: { type: "collab_tool_call", tool: "spawn_agent" },
    }) + "\n",
  );
  return root;
}

test("passes only complete main-to-subagent gateway evidence", () => {
  expect(checkCodexDelegationArtifacts(fixture(), main, sub)).toMatchObject({
    ok: true,
    errors: [],
  });
});

test("fails when the subagent request never reached its gateway route", () => {
  const root = fixture({
    gateway: [
      {
        role: "main",
        provider: "allin-ai",
        model: "gpt-6.2-sol",
        host: "allincode.top",
        method: "POST",
        path: "/v1/responses",
        status: 200,
        ok: true,
      },
    ],
  });
  expect(checkCodexDelegationArtifacts(root, main, sub).errors).toContain(
    "subagent gateway request was not observed as 2xx",
  );
});

test("fails when spawn or child completion evidence is missing", () => {
  const root = fixture({
    delegation: {
      schemaVersion: 1,
      spawnCalls: [],
      childCompletions: [],
      markers: { parentMain: true, parentSubagent: false },
    },
  });
  const result = checkCodexDelegationArtifacts(root, main, sub);
  expect(result.ok).toBe(false);
  expect(result.errors).toContain(
    "no native spawn_agent call with a receiver was found",
  );
  expect(result.errors).toContain("no completed child agent was found");
});

test("fails when final markers or native collab evidence are missing", () => {
  const result = checkCodexDelegationArtifacts(
    fixture({ finalText: "CODEX_MAIN_PROBE_A only" }),
    main,
    sub,
  );
  expect(result.errors).toContain("final text is missing the subagent marker");
});

test("rejects content-bearing gateway fields", () => {
  const root = fixture({
    gateway: [
      {
        role: "main",
        provider: "allin-ai",
        model: "gpt-6.2-sol",
        host: "allincode.top",
        method: "POST",
        path: "/v1/responses",
        status: 200,
        ok: true,
        authorization: "secret",
      },
      {
        role: "subagent",
        provider: "opencode",
        model: "deepseek-v4.1-flash",
        host: "opencode.ai",
        method: "POST",
        path: "/v1/responses",
        status: 200,
        ok: true,
      },
    ],
  });
  expect(checkCodexDelegationArtifacts(root, main, sub).errors).toContain(
    "gateway.jsonl contains content-bearing or credential fields",
  );
});
