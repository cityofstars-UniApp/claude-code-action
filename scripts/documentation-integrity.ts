import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

export const defaultDocumentationRoots = ["docs", "flows"] as const;

export type DocumentationIntegrityIssueCode =
  | "control-character"
  | "literal-escape"
  | "unclosed-fence";

export interface DocumentationIntegrityIssue {
  path: string;
  line: number;
  column: number;
  code: DocumentationIntegrityIssueCode;
  message: string;
}

interface TextRange {
  start: number;
  end: number;
}

interface MarkdownLine extends TextRange {
  contentEnd: number;
  content: string;
}

const inlineEscapePattern = /\\[nrtfbv]/g;

function markdownLines(text: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let start = 0;
  while (start < text.length) {
    let contentEnd = start;
    while (
      contentEnd < text.length &&
      text[contentEnd] !== "\n" &&
      text[contentEnd] !== "\r"
    ) {
      contentEnd += 1;
    }
    let end = contentEnd;
    if (text[end] === "\r") end += 1;
    if (text[end] === "\n") end += 1;
    lines.push({
      start,
      contentEnd,
      end,
      content: text.slice(start, contentEnd),
    });
    start = end;
  }
  return lines;
}

function positionAt(text: string, index: number) {
  const lines = text.slice(0, index).split(/\r\n|\r|\n/);
  return {
    line: lines.length,
    column: Array.from(lines.at(-1) ?? "").length + 1,
  };
}

function markRange(mask: Uint8Array, range: TextRange) {
  mask.fill(1, range.start, range.end);
}

// Indented code blocks are intentionally not modeled. This scanner covers
// Markdown prose and common fenced/inline code used by this repository.
function frontmatter(lines: readonly MarkdownLine[]): {
  range?: TextRange;
  nextLine: number;
} {
  const first = lines[0]?.content.replace(/^\uFEFF/, "");
  if (first !== "---") return { nextLine: 0 };
  for (let index = 1; index < lines.length; index += 1) {
    if (["---", "..."].includes(lines[index]!.content)) {
      return {
        range: { start: 0, end: lines[index]!.end },
        nextLine: index + 1,
      };
    }
  }
  return { nextLine: 0 };
}

function fencedCode(
  text: string,
  lines: readonly MarkdownLine[],
  firstLine: number,
  path: string,
): { ranges: TextRange[]; issues: DocumentationIntegrityIssue[] } {
  const ranges: TextRange[] = [];
  const issues: DocumentationIntegrityIssue[] = [];
  for (let index = firstLine; index < lines.length; index += 1) {
    const line = lines[index]!;
    const opening = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line.content);
    if (!opening) continue;
    const [, indent = "", marker = "", info = ""] = opening;
    const fence = marker[0]!;
    if (fence === "`" && info.includes("`")) continue;

    const closingPattern = new RegExp(
      `^ {0,3}${fence}{${marker.length},}[ \\t]*$`,
    );
    let closingIndex = -1;
    for (let candidate = index + 1; candidate < lines.length; candidate += 1) {
      if (closingPattern.test(lines[candidate]!.content)) {
        closingIndex = candidate;
        break;
      }
    }

    if (closingIndex === -1) {
      const position = positionAt(text, line.start + indent.length);
      issues.push({
        path,
        ...position,
        code: "unclosed-fence",
        message: `unclosed ${fence.repeat(marker.length)} fenced code block`,
      });
      ranges.push({ start: line.start, end: text.length });
      break;
    }

    ranges.push({ start: line.start, end: lines[closingIndex]!.end });
    index = closingIndex;
  }
  return { ranges, issues };
}

function inlineCode(text: string, mask: Uint8Array): TextRange[] {
  const ranges: TextRange[] = [];
  let index = 0;
  while (index < text.length) {
    if (mask[index]) {
      index += 1;
      continue;
    }
    if (text[index] !== "`") {
      index += 1;
      continue;
    }

    const start = index;
    while (text[index] === "`") index += 1;
    const openerLength = index - start;
    let candidate = index;

    while (candidate < text.length) {
      if (mask[candidate]) {
        candidate += 1;
        continue;
      }
      if (text[candidate] !== "`") {
        candidate += 1;
        continue;
      }

      const closingStart = candidate;
      while (text[candidate] === "`") candidate += 1;
      if (candidate - closingStart === openerLength) {
        const range = { start, end: candidate };
        ranges.push(range);
        markRange(mask, range);
        break;
      }
    }
  }
  return ranges;
}

export function inspectDocumentationText(
  path: string,
  text: string,
): DocumentationIntegrityIssue[] {
  const issues: DocumentationIntegrityIssue[] = [];

  // Control characters are checked against the original bytes regardless of
  // frontmatter, fenced code, or inline code.
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index)!;
    const isForbiddenControl =
      (codePoint < 0x20 && ![0x09, 0x0a, 0x0d].includes(codePoint)) ||
      codePoint === 0x7f;
    if (isForbiddenControl) {
      issues.push({
        path,
        ...positionAt(text, index),
        code: "control-character",
        message: `forbidden control character U+${codePoint
          .toString(16)
          .toUpperCase()
          .padStart(4, "0")}`,
      });
    }
    index += codePoint > 0xffff ? 2 : 1;
  }

  const lines = markdownLines(text);
  const frontmatterRange = frontmatter(lines);
  const mask = new Uint8Array(text.length);
  if (frontmatterRange.range) markRange(mask, frontmatterRange.range);

  const fenced = fencedCode(text, lines, frontmatterRange.nextLine, path);
  issues.push(...fenced.issues);
  for (const range of fenced.ranges) markRange(mask, range);
  inlineCode(text, mask);

  for (const match of text.matchAll(inlineEscapePattern)) {
    if (mask[match.index]) continue;
    issues.push({
      path,
      ...positionAt(text, match.index),
      code: "literal-escape",
      message: `unexpected literal escape ${JSON.stringify(match[0])}`,
    });
  }

  return issues.toSorted(
    (left, right) =>
      left.line - right.line ||
      left.column - right.column ||
      left.code.localeCompare(right.code),
  );
}

async function markdownFiles(
  root: string,
  directory: string,
): Promise<string[]> {
  const entries = await readdir(resolve(root, directory), {
    withFileTypes: true,
  });
  const files: string[] = [];
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const path = resolve(root, directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await markdownFiles(root, relative(root, path))));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(path);
    }
  }
  return files;
}

export async function inspectDocumentation(
  root: string,
  roots: readonly string[] = defaultDocumentationRoots,
  overrides: ReadonlyMap<string, string> = new Map(),
): Promise<DocumentationIntegrityIssue[]> {
  const files = (
    await Promise.all(
      uniqueDocumentationRoots(roots).map((path) => markdownFiles(root, path)),
    )
  )
    .flat()
    .sort();
  const issues: DocumentationIntegrityIssue[] = [];
  for (const path of files) {
    const relativePath = relative(root, path).replaceAll("\\", "/");
    issues.push(
      ...inspectDocumentationText(
        relativePath,
        overrides.get(relativePath) ?? (await readFile(path, "utf8")),
      ),
    );
  }
  return issues;
}

function uniqueDocumentationRoots(roots: readonly string[]): string[] {
  return [...new Set(roots)];
}

export function formatDocumentationIntegrityIssues(
  issues: readonly DocumentationIntegrityIssue[],
): string {
  return issues
    .map(
      ({ path, line, column, message }) =>
        `${path}:${line}:${column}: ${message}`,
    )
    .join("\n");
}

export function assertDocumentationIntegrity(
  issues: readonly DocumentationIntegrityIssue[],
): void {
  if (issues.length === 0) return;
  throw new Error(
    `Documentation integrity check failed:\n${formatDocumentationIntegrityIssues(issues)}`,
  );
}
