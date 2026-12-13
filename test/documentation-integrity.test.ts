import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDocumentationIntegrity,
  formatDocumentationIntegrityIssues,
  inspectDocumentation,
  inspectDocumentationText,
} from "../scripts/documentation-integrity";
import { repositoryRoot } from "../scripts/generate-docs";

test("literal escapes are ignored only in frontmatter and code", () => {
  const text = [
    "---",
    'description: "frontmatter \\n sample"',
    "---",
    "Prose `\\n` and ``multi `\\r` sample``.",
    "   ```ts title=example",
    'const value = "\\t";',
    "   `````",
    "~~~text",
    'const other = "\\f";',
    "~~~",
    "",
    "Unexpected \\v and \\b.",
  ].join("\n");

  const issues = inspectDocumentationText("docs/example.md", text);
  expect(issues).toHaveLength(2);
  expect(
    issues.map(({ line, code, message }) => ({ line, code, message })),
  ).toEqual([
    {
      line: 12,
      code: "literal-escape",
      message: 'unexpected literal escape "\\\\v"',
    },
    {
      line: 12,
      code: "literal-escape",
      message: 'unexpected literal escape "\\\\b"',
    },
  ]);
});

test("control characters are never masked by frontmatter or code", () => {
  const control = String.fromCharCode(0x0b);
  const text = [
    "---",
    `note: "${control}"`,
    "---",
    "Inline `" + control + "`.",
    "```text",
    control,
    "```",
  ].join("\n");

  const issues = inspectDocumentationText("docs/example.md", text);
  expect(issues.map(({ line, code }) => ({ line, code }))).toEqual([
    { line: 2, code: "control-character" },
    { line: 4, code: "control-character" },
    { line: 6, code: "control-character" },
  ]);
});

test("inline code does not pair across Markdown blocks", () => {
  const text = [
    "First `unfinished",
    "",
    "Middle \\n must be reported.",
    "",
    "Third `value`.",
  ].join("\n");

  const issues = inspectDocumentationText("docs/example.md", text);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({
    line: 3,
    column: 8,
    code: "literal-escape",
  });
});

test("escaped backticks do not open inline code", () => {
  const issues = inspectDocumentationText(
    "docs/example.md",
    "Literal \\` ... \\n ... \\`.",
  );
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({
    line: 1,
    column: 16,
    code: "literal-escape",
  });
});

test("blockquote fences mask quoted code without hiding surrounding prose", () => {
  const text = [
    "> >    ```ts title=example",
    "> > quoted \\n",
    "> >",
    "> > nested \\n",
    "> >   `````",
    "",
    "> ~~~text",
    "> quoted \\r",
    "> ~~~~",
    "",
    "Outside \\v.",
  ].join("\n");

  const issues = inspectDocumentationText("docs/example.md", text);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({
    line: 11,
    column: 9,
    code: "literal-escape",
  });
});

test("a quoted fence cannot close after its container breaks", () => {
  const text = [
    "> ```text",
    "> opening",
    "",
    "> outside \\n prose",
    "> ```",
  ].join("\n");

  const issues = inspectDocumentationText("docs/example.md", text);
  expect(issues).toEqual(
    expect.arrayContaining([
      {
        path: "docs/example.md",
        line: 1,
        column: 3,
        code: "unclosed-fence",
        message: "unclosed ``` fenced code block",
      },
      {
        path: "docs/example.md",
        line: 4,
        column: 11,
        code: "literal-escape",
        message: 'unexpected literal escape "\\\\n"',
      },
    ]),
  );
});

test("an unclosed blockquote fence reports its container line", () => {
  const issues = inspectDocumentationText(
    "docs/example.md",
    ["> ```ts", "> quoted code"].join("\n"),
  );
  expect(issues).toContainEqual({
    path: "docs/example.md",
    line: 1,
    column: 3,
    code: "unclosed-fence",
    message: "unclosed ``` fenced code block",
  });
});

test("a BOM does not hide a first-line fenced block", () => {
  const bom = String.fromCharCode(0xfeff);
  const text = [
    bom + "```ts",
    'const value = "\\n";',
    "```",
    "Outside \\t.",
  ].join("\n");

  const issues = inspectDocumentationText("docs/example.md", text);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({
    line: 4,
    column: 9,
    code: "literal-escape",
  });
});

test.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
])(
  "reports multibyte lines, repeated violations, and positions with %s",
  (_label, eol) => {
    const text = [
      "alpha",
      `é😀${String.fromCharCode(0x0c)}X${String.fromCharCode(0x07)}Y\\n\\rZ${String.fromCharCode(0x85)}`,
    ].join(eol);

    const issues = inspectDocumentationText("docs/example.md", text);
    expect(
      issues.map(({ line, column, code }) => ({ line, column, code })),
    ).toEqual([
      { line: 2, column: 3, code: "control-character" },
      { line: 2, column: 5, code: "control-character" },
      { line: 2, column: 7, code: "literal-escape" },
      { line: 2, column: 9, code: "literal-escape" },
      { line: 2, column: 12, code: "control-character" },
    ]);
    expect(formatDocumentationIntegrityIssues(issues).split("\n")[0]).toBe(
      "docs/example.md:2:3: forbidden control character U+000C",
    );
  },
);

test("an unclosed fence is an error rather than a mask to EOF", () => {
  const issues = inspectDocumentationText(
    "config/example.md",
    ["```ts", 'const value = "\\n";'].join("\n"),
  );
  expect(issues).toContainEqual({
    path: "config/example.md",
    line: 1,
    column: 1,
    code: "unclosed-fence",
    message: "unclosed ``` fenced code block",
  });
});

test("scans only docs and config while skipping frontmatter literal escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "documentation-integrity-"));
  try {
    await mkdir(join(root, "docs/nested"), { recursive: true });
    await mkdir(join(root, "config/skills/example"), { recursive: true });
    await mkdir(join(root, "ignored"), { recursive: true });
    await writeFile(
      join(root, "docs/frontmatter.md"),
      ["---", 'note: "legal \\n"', "---", "", "Clean prose."].join("\n"),
    );
    await writeFile(
      join(root, "docs/nested/bad.md"),
      "Unexpected \\n outside code.",
    );
    await writeFile(
      join(root, "config/skills/example/SKILL.md"),
      ["---", 'description: "legal \\r"', "---", "", "Clean skill."].join("\n"),
    );
    await writeFile(
      join(root, "ignored/bad.md"),
      `Ignored ${String.fromCharCode(0x0c)} control.`,
    );

    expect(await inspectDocumentation(root)).toEqual([
      {
        path: "docs/nested/bad.md",
        line: 1,
        column: 12,
        code: "literal-escape",
        message: 'unexpected literal escape "\\\\n"',
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("inspection can evaluate prospective generator contents", async () => {
  const root = await mkdtemp(join(tmpdir(), "documentation-integrity-"));
  try {
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(
      join(root, "docs/page.md"),
      `Stored ${String.fromCharCode(0x0c)} content.`,
    );
    const overrides = new Map<string, string>([
      ["docs/page.md", "Clean prospective content."],
    ]);

    expect(await inspectDocumentation(root, ["docs"])).toHaveLength(1);
    expect(await inspectDocumentation(root, ["docs"], overrides)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("repository docs and config are integrity-clean", async () => {
  expect(await inspectDocumentation(repositoryRoot)).toEqual([]);
});

test("assertions aggregate path and position diagnostics", () => {
  const issues = inspectDocumentationText(
    "docs/example.md",
    `bad ${String.fromCharCode(0x0c)} control`,
  );
  expect(() => assertDocumentationIntegrity(issues)).toThrow(
    "docs/example.md:1:5: forbidden control character U+000C",
  );
});

test("indented code blocks are intentionally not modeled", () => {
  // This scanner only parses fenced and inline code. If indented-code support
  // becomes necessary, add it without weakening the unclosed-fence behavior.
  const issues = inspectDocumentationText(
    "docs/example.md",
    '    const value = "\\n";',
  );
  expect(issues).toHaveLength(1);
  expect(issues[0]?.code).toBe("literal-escape");
});
