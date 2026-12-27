import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { format, resolveConfig } from "prettier";
import { codebuddyDocsBlocks } from "./codebuddy-docs";
import { codexDocsBlocks } from "./codex-docs";
import { diagnosticsDocsBlocks } from "./diagnostics-docs";
import {
  assertDocumentationIntegrity,
  defaultDocumentationRoots,
  inspectDocumentation,
  inspectDocumentationText,
  type DocumentationIntegrityIssue,
} from "./documentation-integrity";
import { flowDocsBlocks } from "./flow-docs";
import { promptDocsPages } from "./prompt-assembly-docs";
import { workflowDocsPages } from "./workflow-docs";
import { workflowVariablesDocsBlocks } from "./workflow-variables";

export const repositoryRoot = resolve(import.meta.dir, "..");
export const regenerationCommand = "bun run docs:generate";

export interface GeneratedPage {
  path: string;
  blocks: Record<string, (root: string) => string | Promise<string>>;
}

export interface SyncGeneratedDocsOptions {
  documentationRoots?: readonly string[];
}

const generatedPages: readonly GeneratedPage[] = [
  {
    path: "docs/guides/configuration.md",
    blocks: workflowVariablesDocsBlocks,
  },
  {
    path: "docs/base-action/diagnostics.md",
    blocks: diagnosticsDocsBlocks,
  },
  {
    path: "docs/base-action/backend/codebuddy.md",
    blocks: codebuddyDocsBlocks,
  },
  {
    path: "docs/actions/root-action.md",
    blocks: {
      "diagnostic-action-mapping":
        diagnosticsDocsBlocks["diagnostic-action-mapping"],
    },
  },
  {
    path: "docs/base-action/backend/codex.md",
    blocks: codexDocsBlocks,
  },
  {
    path: "config/README.md",
    blocks: flowDocsBlocks,
  },
  ...workflowDocsPages,
  ...promptDocsPages,
];

interface BlockRange {
  name: string;
  start: number;
  end: number;
  eol: "\n" | "\r\n";
}

function findBlocks(page: GeneratedPage, contents: string): BlockRange[] {
  const marker = /^<!-- (BEGIN|END) GENERATED: ([a-z0-9-]+) -->$/;
  const blocks: BlockRange[] = [];
  let open: Omit<BlockRange, "end"> | undefined;
  const seen = new Set<string>();
  for (const line of contents.matchAll(/[^\r\n]*(?:\r\n|\n|$)/g)) {
    if (!/<!--\s*(?:BEGIN|END)\s+GENERATED\b/i.test(line[0])) continue;
    const [, kind, name] = marker.exec(line[0].trimEnd()) ?? [];
    const error = (reason: string) => new Error(`${page.path}: ${reason}`);
    if (!kind || !name || !Object.hasOwn(page.blocks, name)) {
      throw error(`unexpected generated marker ${line[0].trim()}`);
    }

    if (kind === "BEGIN") {
      if (open || seen.has(name) || !line[0].endsWith("\n")) {
        throw error(`invalid BEGIN GENERATED marker for ${name}`);
      }
      seen.add(name);
      open = {
        name,
        start: line.index + line[0].length,
        eol: line[0].endsWith("\r\n") ? "\r\n" : "\n",
      };
    } else {
      if (open?.name !== name) {
        throw error(`unmatched END GENERATED marker for ${name}`);
      }
      blocks.push({ ...open, end: line.index });
      open = undefined;
    }
  }
  if (open) {
    throw new Error(
      `${page.path}: missing END GENERATED marker for ${open.name}`,
    );
  }
  for (const name of Object.keys(page.blocks)) {
    if (!seen.has(name)) {
      throw new Error(
        `${page.path}: missing BEGIN GENERATED marker for ${name}`,
      );
    }
  }
  return blocks;
}

function uniqueIntegrityIssues(
  issues: readonly DocumentationIntegrityIssue[],
): DocumentationIntegrityIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = [
      issue.path,
      issue.line,
      issue.column,
      issue.code,
      issue.message,
    ].join(":");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function syncGeneratedDocs(
  root: string,
  mode: "check" | "write",
  pages = generatedPages,
  options: SyncGeneratedDocsOptions = {},
): Promise<string[]> {
  // Validate markers across all pages before rendering or writing any changes.
  const sources = await Promise.all(
    pages.map(async (page) => {
      const path = resolve(root, page.path);
      const contents = await readFile(path, "utf8");
      return { page, path, contents, blocks: findBlocks(page, contents) };
    }),
  );
  const updates = await Promise.all(
    sources.map(async ({ page, path, contents, blocks }) => {
      const options = await resolveConfig(path);
      let rendered = contents;
      for (const { name, start, end, eol } of blocks.toReversed()) {
        const body = await format(await page.blocks[name]!(root), {
          ...options,
          filepath: path,
          endOfLine: "lf",
        });
        rendered =
          rendered.slice(0, start) +
          eol +
          body.trimEnd().replaceAll("\n", eol) +
          eol.repeat(2) +
          rendered.slice(end);
      }
      return { path, relativePath: page.path, contents, rendered };
    }),
  );
  const renderedDocumentation = new Map(
    updates.map(({ relativePath, rendered }) => [relativePath, rendered]),
  );
  const integrityIssues = [
    ...updates.flatMap(({ relativePath, rendered }) =>
      inspectDocumentationText(relativePath, rendered),
    ),
    ...(options.documentationRoots
      ? await inspectDocumentation(
          root,
          options.documentationRoots,
          renderedDocumentation,
        )
      : []),
  ];
  assertDocumentationIntegrity(uniqueIntegrityIssues(integrityIssues));

  const stale = updates.filter(
    ({ contents, rendered }) => contents !== rendered,
  );
  if (mode === "write") {
    for (const { path, rendered } of stale) {
      await writeFile(path, rendered, "utf8");
    }
  }
  return stale.map(({ relativePath }) => relativePath);
}

if (import.meta.main) {
  try {
    const mode = process.argv[2] ?? "write";
    if (mode !== "check" && mode !== "write") {
      throw new Error("Usage: bun scripts/generate-docs.ts [write|check]");
    }
    const stale = await syncGeneratedDocs(
      repositoryRoot,
      mode,
      generatedPages,
      { documentationRoots: defaultDocumentationRoots },
    );
    if (mode === "check" && stale.length > 0) {
      console.error(
        `Stale generated documentation:\n${stale.join("\n")}\nRun ${regenerationCommand}`,
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
