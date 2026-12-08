import { readFile } from "node:fs/promises";
import { join } from "node:path";

type ActionEntry = {
  readonly description?: string;
  readonly default?: unknown;
};

type ActionMetadata = {
  readonly inputs?: Record<string, ActionEntry>;
};

function inlineCode(value: string): string {
  return `\`${value.replaceAll("`", "\\`")}\``;
}

function tableCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
}

/**
 * The managed PR context input controls a security-sensitive execution mode,
 * so its public contract is generated directly from action.yml.
 */
export async function renderManagedPrContextActionMapping(
  root: string,
): Promise<string> {
  const action = Bun.YAML.parse(
    await readFile(join(root, "action.yml"), "utf8"),
  ) as ActionMetadata;
  const input = action.inputs?.managed_pr_context;
  if (input === undefined) {
    throw new Error("action.yml is missing the managed_pr_context input");
  }
  if (input.default !== "diff") {
    throw new Error("action.yml managed_pr_context must default to diff");
  }
  return [
    "| Input | Accepted values | Default | Scope | Description |",
    "| --- | --- | --- | --- | --- |",
    `| ${inlineCode("managed_pr_context")} | ${inlineCode("diff")}, ${inlineCode("repository")} | ${inlineCode("diff")} | Legacy-only compatibility input for the pre-flow ${inlineCode("managed_pr")} path; do not set with ${inlineCode("flow_id")} | ${tableCell(input.description ?? "")} |`,
  ].join("\n");
}

export const actionDocsBlocks = {
  "managed-pr-context-action-mapping": renderManagedPrContextActionMapping,
};
