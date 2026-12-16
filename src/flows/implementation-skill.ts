import { readFile } from "node:fs/promises";
import { join } from "node:path";

const CANONICAL_URL =
  /^https:\/\/api\.github\.com\/repos\/cityofstars-UniApp\/\.github\/contents\/\.agents\/skills\/dsh-pr-description\/SKILL\.md\?ref=[0-9a-f]{40}$/;
const MAX_SKILL_BYTES = 32 * 1024;
const SKILL_HEADER = /^---\r?\nname: dsh-pr-description\r?\n/;

export async function loadImplementationPrSkill(input: {
  readonly actionRoot: string;
  readonly signal: AbortSignal;
  readonly fetchSkill?: typeof fetch;
}): Promise<string> {
  const source = (
    await readFile(
      join(input.actionRoot, "config/skills/dsh-pr-description/SKILL.md"),
      "utf8",
    )
  ).trim();
  if (!CANONICAL_URL.test(source))
    throw new Error(
      "PR_SKILL_INVALID: Expected the pinned canonical skill URL.",
    );
  try {
    const response = await (input.fetchSkill ?? fetch)(source, {
      headers: { Accept: "application/vnd.github.raw+json" },
      redirect: "error",
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok || response.body === null)
      throw new Error("Missing response body");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let content = "";
    const reader = response.body.getReader();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_SKILL_BYTES) throw new Error("Response too large");
        content += decoder.decode(chunk.value, { stream: true });
      }
      content += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (!SKILL_HEADER.test(content) || content.includes("\0"))
      throw new Error("Invalid skill content");
    return content;
  } catch {
    input.signal.throwIfAborted();
    throw new Error(
      "PR_SKILL_UNAVAILABLE: The pinned PR skill could not be read.",
    );
  }
}
