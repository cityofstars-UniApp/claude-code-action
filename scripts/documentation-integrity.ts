import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

export const defaultDocumentationRoots = ["docs", "config"] as const;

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

const byteOrderMark = "\uFEFF";

function lineText(line: MarkdownLine, index: number): string {
  return index === 0 && line.content.startsWith(byteOrderMark)
    ? line.content.slice(byteOrderMark.length)
    : line.content;
}

function lineBomLength(line: MarkdownLine, index: number): number {
  return index === 0 && line.content.startsWith(byteOrderMark)
    ? byteOrderMark.length
    : 0;
}

interface BlockquoteContent {
  depth: number;
  content: string;
  offset: number;
}

function blockquoteContent(content: string): BlockquoteContent {
  let depth = 0;
  let offset = 0;
  while (offset < content.length) {
    const marker = /^( {0,3})>( ?)/.exec(content.slice(offset));
    if (!marker) break;
    offset += marker[0].length;
    depth += 1;
  }
  return { depth, content: content.slice(offset), offset };
}

// Indented code blocks are intentionally not modeled. The scanner handles
// Markdown prose plus ordinary and blockquoted fenced code.
function frontmatter(lines: readonly MarkdownLine[]): {
  range?: TextRange;
  nextLine: number;
} {
  const first = lines[0] ? lineText(lines[0], 0) : undefined;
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

interface FenceOpening {
  depth: number;
  marker: string;
  info: string;
  positionOffset: number;
}

function fenceOpening(
  line: MarkdownLine,
  index: number,
): FenceOpening | undefined {
  const quote = blockquoteContent(lineText(line, index));
  const opening = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(quote.content);
  if (!opening) return undefined;
  const [, indent = "", marker = "", info = ""] = opening;
  return {
    depth: quote.depth,
    marker,
    info,
    positionOffset: lineBomLength(line, index) + quote.offset + indent.length,
  };
}

function staysWithinFenceContainer(
  line: MarkdownLine,
  index: number,
  opening: FenceOpening,
): boolean {
  if (opening.depth === 0) return true;
  return blockquoteContent(lineText(line, index)).depth >= opening.depth;
}

function isFenceClosing(
  line: MarkdownLine,
  index: number,
  opening: FenceOpening,
): boolean {
  const quote = blockquoteContent(lineText(line, index));
  if (quote.depth !== opening.depth) return false;
  const fence = opening.marker[0]!;
  return new RegExp(`^ {0,3}${fence}{${opening.marker.length},}[ \\t]*$`).test(
    quote.content,
  );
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
    const opening = fenceOpening(line, index);
    if (!opening) continue;
    if (opening.marker[0] === "`" && opening.info.includes("`")) continue;

    let closingIndex = -1;
    let containerBreakIndex = -1;
    for (let candidate = index + 1; candidate < lines.length; candidate += 1) {
      if (!staysWithinFenceContainer(lines[candidate]!, candidate, opening)) {
        containerBreakIndex = candidate;
        break;
      }
      if (isFenceClosing(lines[candidate]!, candidate, opening)) {
        closingIndex = candidate;
        break;
      }
    }

    if (closingIndex === -1) {
      issues.push({
        path,
        ...positionAt(text, line.start + opening.positionOffset),
        code: "unclosed-fence",
        message: `unclosed ${opening.marker} fenced code block`,
      });
      if (containerBreakIndex === -1) {
        ranges.push({ start: line.start, end: text.length });
        break;
      }
      const lastContainedLine = lines[containerBreakIndex - 1] ?? line;
      ranges.push({ start: line.start, end: lastContainedLine.end });
      index = containerBreakIndex - 1;
      continue;
    }

    ranges.push({ start: line.start, end: lines[closingIndex]!.end });
    index = closingIndex;
  }
  return { ranges, issues };
}

function lineIsFullyMasked(line: MarkdownLine, mask: Uint8Array): boolean {
  for (let index = line.start; index < line.contentEnd; index += 1) {
    if (!mask[index]) return false;
  }
  return true;
}

function isAtxHeading(content: string): boolean {
  return /^ {0,3}#{1,6}(?:\s|$)/.test(content);
}

function isThematicBreak(content: string): boolean {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(
    content,
  );
}

function isListMarker(content: string): boolean {
  return /^ {0,3}(?:(?:[-+*])|(?:\d{1,9}[.)]))[ \t]+/.test(content);
}

function isSetextUnderline(content: string): boolean {
  return /^ {0,3}(?:=+|-+)[ \t]*$/.test(content);
}

function inlineBlocks(
  lines: readonly MarkdownLine[],
  mask: Uint8Array,
  firstLine: number,
): TextRange[] {
  const blocks: TextRange[] = [];
  let start: number | undefined;
  let blockquoteDepth = 0;
  const finish = (end: number) => {
    if (start !== undefined && end > start) blocks.push({ start, end });
    start = undefined;
  };

  for (let index = firstLine; index < lines.length; index += 1) {
    const line = lines[index]!;
    const content = lineText(line, index);
    const quote = blockquoteContent(content);
    if (content.trim() === "" || quote.content.trim() === "") {
      finish(line.start);
      continue;
    }
    if (lineIsFullyMasked(line, mask)) {
      finish(line.start);
      continue;
    }

    const depth = quote.depth;
    const startsNewBlock =
      depth !== blockquoteDepth ||
      isAtxHeading(quote.content) ||
      isThematicBreak(quote.content) ||
      isListMarker(quote.content);
    if (start !== undefined && startsNewBlock) finish(line.start);
    if (start === undefined) {
      start = line.start;
      blockquoteDepth = depth;
    }

    if (isAtxHeading(quote.content) || isThematicBreak(quote.content)) {
      finish(line.end);
    } else if (isSetextUnderline(quote.content)) {
      finish(line.end);
    }
  }
  finish(lines.at(-1)?.end ?? 0);
  return blocks;
}

function isEscaped(text: string, index: number): boolean {
  let slashCount = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && text[cursor] === "\\";
    cursor -= 1
  ) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

function inlineCode(
  text: string,
  mask: Uint8Array,
  blocks: readonly TextRange[],
): TextRange[] {
  const ranges: TextRange[] = [];
  for (const block of blocks) {
    let index = block.start;
    while (index < block.end) {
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
      if (isEscaped(text, start)) continue;
      let candidate = index;

      while (candidate < block.end) {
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
        if (
          candidate - closingStart === openerLength &&
          !isEscaped(text, closingStart)
        ) {
          const range = { start, end: candidate };
          ranges.push(range);
          markRange(mask, range);
          break;
        }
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
      codePoint === 0x7f ||
      (codePoint >= 0x80 && codePoint <= 0x9f);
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
  const blocks = inlineBlocks(lines, mask, frontmatterRange.nextLine);
  inlineCode(text, mask, blocks);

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
