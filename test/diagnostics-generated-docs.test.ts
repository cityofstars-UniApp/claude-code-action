import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  diagnosticsDocsBlocks,
  renderDiagnosticActionMapping,
  renderDiagnosticArtifacts,
  renderDiagnosticCommandFields,
  renderDiagnosticGatewayFields,
  renderDiagnosticLimits,
  renderDiagnosticModes,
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
  expect(artifacts).toContain("| `summary.md` | Always |");
  expect(artifacts).toContain("| `commands.jsonl` | Always |");
  expect(artifacts).toContain("| `gateway.jsonl` |");
  expect(artifacts).toContain("| `delegation.json` | Codex managed runs |");
  expect(artifacts).toContain(
    "| `publication.json` | When host publication fails |",
  );
  expect(artifacts).toContain("| `host.log` | Always |");
  expect(artifacts).toContain(
    "| `native.jsonl` | Only when diagnostic mode is `full` |",
  );
});

test("generated diagnostic limits use the canonical bounds", () => {
  const limits = renderDiagnosticLimits();
  expect(limits).toContain("16 KiB (16,384 bytes)");
  expect(limits).toContain("5 MiB (5,242,880 bytes)");
  expect(limits).toContain("1,000");
  expect(limits).toContain("1 MiB (1,048,576 bytes)");
  expect(limits).toContain("100");
  expect(limits).toContain("256 KiB (262,144 bytes)");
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
