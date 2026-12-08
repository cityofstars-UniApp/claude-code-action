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

test.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
])(
  "reports multibyte lines, repeated violations, and positions with %s",
  (_label, eol) => {
    const text = [
      "alpha",
      `é😀${String.fromCharCode(0x0c)}X${String.fromCharCode(0x07)}Y\\n\\r`,
    ].join(eol);

    const issues = inspectDocumentationText("docs/example.md", text);
    expect(
      issues.map(({ line, column, code }) => ({ line, column, code })),
    ).toEqual([
      { line: 2, column: 3, code: "control-character" },
      { line: 2, column: 5, code: "control-character" },
      { line: 2, column: 7, code: "literal-escape" },
      { line: 2, column: 9, code: "literal-escape" },
    ]);
    expect(formatDocumentationIntegrityIssues(issues).split("\n")[0]).toBe(
      "docs/example.md:2:3: forbidden control character U+000C",
    );
  },
);

test("an unclosed fence is an error rather than a mask to EOF", () => {
  const issues = inspectDocumentationText(
    "flows/example.md",
    ["```ts", 'const value = "\\n";'].join("\n"),
  );
  expect(issues).toContainEqual({
    path: "flows/example.md",
    line: 1,
    column: 1,
    code: "unclosed-fence",
    message: "unclosed ``` fenced code block",
  });
});

test("scans only docs and flows while skipping frontmatter literal escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "documentation-integrity-"));
  try {
    await mkdir(join(root, "docs/nested"), { recursive: true });
    await mkdir(join(root, "flows/skills/example"), { recursive: true });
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
      join(root, "flows/skills/example/SKILL.md"),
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

test("repository docs and flows are integrity-clean", async () => {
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
