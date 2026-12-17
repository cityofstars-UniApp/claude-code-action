import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { implementationResultContract } from "../src/flows/implementation-result";
import { loadImplementationPrSkill } from "../src/flows/implementation-skill";
import { commentReplyContract } from "../src/mcp/result-contracts";

const valid = {
  prTitle: "Implement the approved plan",
  prBody:
    "## Motivation\n\nFixes #137\n\n## Changes\n\nUpdate the example.\n\n## Testing\n\n<details><summary>Proof</summary>Passed</details>",
};
const contract = implementationResultContract(137);

test("reserves space for the Issue marker and rejects exact runtime values in PR prose", () => {
  const suffix = "\n\n<!-- host marker -->";
  const body = "a".repeat(65_536 - suffix.length);
  expect(
    commentReplyContract.validateItem({ kind: "reply", body }, suffix).ok,
  ).toBe(true);
  expect(
    commentReplyContract.validateItem(
      { kind: "reply", body: body + "a" },
      suffix,
    ).ok,
  ).toBe(false);
  expect(
    commentReplyContract.validateItem(
      { kind: "reply", body: body + "a" },
      undefined,
    ).ok,
  ).toBe(true);
  const key = "fixture-provider-value-without-recognized-prefix";
  const guarded = implementationResultContract(137, [key]);
  expect(guarded.validateItem({ ...valid, prTitle: key }, undefined).ok).toBe(
    false,
  );
  expect(
    guarded.validateItem({ ...valid, prBody: valid.prBody + key }, undefined)
      .ok,
  ).toBe(false);
});

test("a comment result cannot impersonate the Host plan marker", () => {
  expect(
    commentReplyContract.validateItem(
      {
        kind: "reply",
        body: "Plan\n\n<!-- agent-issue-reply v=1 repository=1 issue=137 trigger=issue-comment:5 run=6 -->",
      },
      undefined,
    ),
  ).toMatchObject({ ok: false, code: "invalid-item" });
});

test("implementation result validates the description without rewriting it", () => {
  expect(contract.validateItem(valid, undefined)).toEqual({
    ok: true,
    value: valid,
  });
  for (const item of [
    { ...valid, no_change: true },
    { ...valid, changedPaths: [] },
    { ...valid, prBody: valid.prBody.replace("#137", "#138") },
    { ...valid, prBody: `${valid.prBody}\nCloses owner/repository#45` },
    { ...valid, prBody: `${valid.prBody}\n<!-- agent-publication v=1 -->` },
    {
      ...valid,
      prBody: valid.prBody.replace("## Changes", "## Changes extra"),
    },
  ])
    expect(contract.validateItem(item, undefined)).toMatchObject({
      ok: false,
      code: "invalid-item",
    });
});

test("finalization defers the PR prose requirement to the Host", async () => {
  const yes = { requiresPullRequestText: async () => true };
  const no = { requiresPullRequestText: async () => false };
  expect(await contract.validateResult([{}], no)).toEqual({
    ok: true,
    value: {},
  });
  expect(await contract.validateResult([{}], yes)).toMatchObject({
    ok: false,
    code: "invalid-item",
  });
  expect(await contract.validateResult([], no)).toMatchObject({
    ok: false,
    code: "missing-result",
  });
  expect(await contract.validateResult([valid], yes)).toEqual({
    ok: true,
    value: valid,
  });
});

test("loads the exact pinned skill and rejects unpinned or unreachable sources", async () => {
  const root = await mkdtemp(join(tmpdir(), "implementation-skill-"));
  const signal = new AbortController().signal;
  try {
    const dir = join(root, "config/skills/dsh-pr-description");
    const path = join(dir, "SKILL.md");
    await mkdir(dir, { recursive: true });
    const prefix =
      "https://api.github.com/repos/cityofstars-UniApp/.github/contents/.agents/skills/dsh-pr-description/SKILL.md?ref=";
    const pin = `${prefix}${"a".repeat(40)}`;
    const content =
      "---\nname: dsh-pr-description\n---\n# Writing PR descriptions\n";
    const stub = Object.assign(
      async (url: string | URL | Request, options?: RequestInit) => {
        expect(url).toBe(pin);
        expect(options?.redirect).toBe("error");
        return new Response(content);
      },
      { preconnect: fetch.preconnect },
    );
    await writeFile(path, `${pin}\n`);
    expect(
      await loadImplementationPrSkill({
        actionRoot: root,
        signal,
        fetchSkill: stub,
      }),
    ).toBe(content);
    await expect(
      loadImplementationPrSkill({
        actionRoot: root,
        signal,
        fetchSkill: Object.assign(
          async () => new Response(null, { status: 503 }),
          { preconnect: fetch.preconnect },
        ),
      }),
    ).rejects.toThrow("PR_SKILL_UNAVAILABLE");
    await writeFile(path, `${prefix}main\n`);
    await expect(
      loadImplementationPrSkill({ actionRoot: root, signal, fetchSkill: stub }),
    ).rejects.toThrow("PR_SKILL_INVALID");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
