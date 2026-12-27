import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  diagnosticsDocsBlocks,
  renderDiagnosticActionMapping,
  renderDiagnosticArtifacts,
  renderDiagnosticCommandFields,
  renderDiagnosticHostProcessFields,
  renderDiagnosticGatewayFields,
  renderDiagnosticLimits,
  renderDiagnosticModes,
  renderRepositoryContextBudgets,
  renderRepositoryContextDiagnostics,
  renderRepositoryContextFields,
  renderRepositoryContextPhases,
} from "../scripts/diagnostics-docs";
import { repositoryRoot } from "../scripts/generate-docs";

type ActionEntry = {
  readonly description?: string;
  readonly default?: unknown;
  readonly value?: string;
};

type ActionMetadata = {
  readonly inputs?: Record<string, ActionEntry>;
  readonly outputs?: Record<string, ActionEntry>;
};

test("generated diagnostic action mapping matches action.yml", async () => {
  const action = Bun.YAML.parse(
    await readFile(join(repositoryRoot, "action.yml"), "utf8"),
  ) as ActionMetadata;
  const mapping = await renderDiagnosticActionMapping(repositoryRoot);
  const inputs = Object.entries(action.inputs ?? {}).filter(([name]) =>
    name.startsWith("diagnostic_"),
  );
  const outputs = Object.entries(action.outputs ?? {}).filter(([name]) =>
    name.startsWith("diagnostic_"),
  );

  expect(inputs.map(([name]) => name)).toContain("diagnostic_mode");
  expect(outputs.map(([name]) => name)).toContain("diagnostic_dir");
  for (const [name, entry] of inputs) {
    expect(mapping).toContain("| Input | `" + name + "` |");
    expect(mapping).toContain(entry.description ?? "");
  }
  for (const [name, entry] of outputs) {
    expect(mapping).toContain("| Output | `" + name + "` |");
    expect(mapping).toContain(entry.description ?? "");
    expect(mapping).toContain(entry.value ?? "");
  }
  expect(action.inputs?.diagnostic_mode?.default).toBe("summary");
});

test("generated diagnostic mode and artifact contracts include conditional native capture", () => {
  const modes = renderDiagnosticModes();
  expect(modes).toContain("| `summary` |");
  expect(modes).toContain("| `full` |");
  expect(modes).toContain("Default.");
  expect(modes).toContain("`native.jsonl`");

  const artifacts = renderDiagnosticArtifacts();
  expect(artifacts).toContain(
    "| `agent.json` | Always in each Agent directory |",
  );
  expect(artifacts).toContain("| `summary.md` | Always |");
  expect(artifacts).toContain(
    "| `stages.json` | At the root of each workflow diagnostics package |",
  );
  expect(artifacts).toContain(
    "| `result-mcp.jsonl` | When the attempt provides Result MCP events |",
  );
  expect(artifacts).toContain("| `commands.jsonl` | Always |");
  expect(artifacts).toContain("| `gateway.jsonl` |");
  expect(artifacts).toContain("| `delegation.json` | Codex managed runs |");
  expect(artifacts).toContain(
    "| `publication.json` | When host publication fails |",
  );
  expect(artifacts).toContain(
    "| `repository-context.json` | When legacy internal repository review context is enabled |",
  );
  expect(artifacts).toContain("| `host.log` | Always |");
  expect(artifacts).toContain("`session.jsonl`");
  expect(artifacts).toContain("`turns.json`");
  expect(artifacts).toContain(
    "| `native.jsonl` | Only when diagnostic mode is `full` |",
  );
});

test("generated repository-context diagnostics include metadata, budgets, and phases", () => {
  const fields = renderRepositoryContextFields();
  for (const name of [
    "contextMode",
    "headSha",
    "baseSha",
    "snapshotEntries",
    "snapshotBytes",
    "diffBytes",
    "allowedTools",
    "readCalls",
    "searchHits",
    "truncated",
    "errors",
  ]) {
    expect(fields).toContain("| `" + name + "` |");
  }
  expect(fields).not.toMatch(/repository content|diff content/i);

  const budgets = renderRepositoryContextBudgets();
  expect(budgets).toContain("5,000");
  expect(budgets).toContain("20 MiB (20,971,520 bytes)");
  expect(budgets).toContain("100,000");
  expect(budgets).toContain("1 GiB (1,073,741,824 bytes)");
  expect(budgets).toContain("64 KiB (65,536 bytes)");
  expect(budgets).toContain("4 MiB (4,194,304 bytes)");
  expect(budgets).toContain("100");
  expect(budgets).toContain("50");
  expect(budgets).toContain("32 KiB (32,768 bytes)");
  expect(budgets).toContain("1 MiB (1,048,576 bytes)");

  const phases = renderRepositoryContextPhases();
  for (const phase of [
    "snapshot",
    "repository-materialization",
    "workspace-mount",
    "workspace-staging",
    "tool-policy",
    "model-request",
    "result-validation",
    "publish",
  ]) {
    expect(phases).toContain("| `" + phase + "` |");
  }
  expect(renderRepositoryContextDiagnostics()).toContain("### Recorded fields");
});

test("generated diagnostic limits use the canonical bounds", () => {
  const limits = renderDiagnosticLimits();
  expect(limits).toContain("16 KiB (16,384 bytes)");
  expect(limits.match(/16 KiB \(16,384 bytes\)/g)).toHaveLength(1);
  expect(limits).toContain("64 KiB (65,536 bytes)");
  expect(limits).toContain("stderr text is never persisted");
  expect(limits).toContain("5 MiB (5,242,880 bytes)");
  expect(limits).toContain("1,000");
  expect(limits).toContain("1 MiB (1,048,576 bytes)");
  expect(limits).toContain("100");
  expect(limits).toContain("256 KiB (262,144 bytes)");
});

test("generated host-process fields include bounded failure evidence", () => {
  const fields = renderDiagnosticHostProcessFields();
  for (const name of [
    "phase",
    "operation",
    "exitCode",
    "signal",
    "timedOut",
    "cancelled",
    "stdioError",
    "closeTimedOut",
    "stderrBytes",
    "stderrOverflow",
  ]) {
    expect(fields).toContain("| `" + name + "` |");
  }
});

test("generated command fields include the normalized command essentials", () => {
  const fields = renderDiagnosticCommandFields();
  for (const name of [
    "command",
    "cwd",
    "exitCode",
    "stdoutTail",
    "stderrTail",
  ]) {
    expect(fields).toContain("| `" + name + "` |");
  }
});

test("the diagnostics page declares every generated block", async () => {
  const page = await readFile(
    join(repositoryRoot, "docs/base-action/diagnostics.md"),
    "utf8",
  );
  for (const name of Object.keys(diagnosticsDocsBlocks)) {
    expect(page).toContain("BEGIN GENERATED: " + name);
    expect(page).toContain("END GENERATED: " + name);
  }
});

test("generated gateway fields stay metadata-only", () => {
  const fields = renderDiagnosticGatewayFields();
  for (const name of [
    "seq",
    "backend",
    "role",
    "provider",
    "model",
    "host",
    "method",
    "path",
    "status",
    "ok",
  ]) {
    expect(fields).toContain("| `" + name + "` |");
  }
  expect(fields).not.toMatch(/request body|response body|authorization/i);
});
