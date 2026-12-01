/**
 * Reads this run's buffered inline-comment calls, applies the configured
 * classification policy, posts the accepted ones, and removes what it handled
 * from the buffer so a replay cannot post a duplicate.
 *
 * Policies (explicit; the default keeps the legacy Claude behavior):
 * - `legacy-claude`: buffered calls are classified with the existing Anthropic
 *   classifier when the `anthropic_api_key` action input is present, and all
 *   unconfirmed calls post otherwise.
 * - `buffered-unclassified`: post `confirmed !== false` calls without calling
 *   any model. This is the default for new backends and must not depend on an
 *   environment key.
 * - `anthropic-classify`: always classify, and require the explicit
 *   `anthropic_api_key` action input. A missing credential is a configuration
 *   error, never a silent switch and never a key read from the environment.
 */
import * as core from "@actions/core";
import { isAbsolute } from "path";
import { createOctokit } from "../github/api/client";
import { isEntityContext, type GitHubContext } from "../github/context";
import { redactSecrets } from "../github/utils/sanitizer";
import { getActionInput } from "./collect-inputs";
import {
  LEGACY_INLINE_COMMENT_BUFFER_PATH,
  assertExplicitBufferPath,
  dedupeBufferedComments,
  readBufferedComments,
  removeBufferedComments,
  type BufferedCommentRecord,
} from "../mcp/inline-comment-buffer";

export const INLINE_COMMENT_CLASSIFICATION_POLICIES = [
  "legacy-claude",
  "buffered-unclassified",
  "anthropic-classify",
] as const;

export type InlineCommentClassificationPolicy =
  (typeof INLINE_COMMENT_CLASSIFICATION_POLICIES)[number];

export const DEFAULT_INLINE_COMMENT_CLASSIFICATION_POLICY: InlineCommentClassificationPolicy =
  "legacy-claude";

/** Upper bound for the classification request so the post step cannot hang. */
export const CLASSIFICATION_TIMEOUT_MS = 10_000;

export type InlineCommentPolicyErrorCode =
  | "MISSING_BUFFER_PATH"
  | "MISSING_CREDENTIAL";

/** Visible configuration error; messages never include credential values. */
export class InlineCommentPolicyError extends Error {
  readonly code: InlineCommentPolicyErrorCode;

  constructor(code: InlineCommentPolicyErrorCode, message: string) {
    super(message);
    this.name = "InlineCommentPolicyError";
    this.code = code;
  }
}

const CLASSIFICATION_PROMPT = `You are classifying PR inline comments as either REAL code review feedback or TEST/PROBE calls.

A TEST/PROBE call is when an automated agent is checking whether a commenting tool works. These typically:
- Start with phrases like "Test comment", "Testing if", "Can I", "Does this work", "Checking if"
- Have generic/placeholder content not specific to any code
- Exist to verify tool functionality, not to provide review feedback

A REAL review comment:
- Discusses specific code, logic, bugs, or style
- Provides actionable feedback for the PR author
- References concrete aspects of the change

For each numbered comment body below, respond with ONLY a JSON array of booleans where true = REAL review comment, false = test/probe. No other text.

Comments:
`;

type ClassificationPlan =
  | { kind: "none"; reason: string }
  | { kind: "anthropic"; apiKey: string };

/**
 * Resolves the policy before any buffer is read. `anthropic-classify` without
 * the explicit action input fails here, before a model is called.
 */
function resolveClassificationPlan(
  policy: InlineCommentClassificationPolicy,
): ClassificationPlan {
  if (policy === "buffered-unclassified") {
    return { kind: "none", reason: "buffered-unclassified" };
  }

  // Not from the environment, where it can be a key for another ANTHROPIC_BASE_URL.
  const apiKey = getActionInput("anthropic_api_key");

  if (policy === "legacy-claude") {
    return apiKey
      ? { kind: "anthropic", apiKey }
      : {
          kind: "none",
          reason:
            "anthropic_api_key not set — skipping classification, posting all unconfirmed comments",
        };
  }

  if (!apiKey) {
    throw new InlineCommentPolicyError(
      "MISSING_CREDENTIAL",
      "anthropic-classify requires the anthropic_api_key action input; it is not read from the environment",
    );
  }
  return { kind: "anthropic", apiKey };
}

function resolveBufferPath(
  policy: InlineCommentClassificationPolicy,
  bufferPath: string | undefined,
): string {
  if (bufferPath !== undefined) {
    // New policies only accept this module's run-scoped file. The legacy
    // policy keeps accepting an explicit absolute path for compatibility.
    return policy === "legacy-claude"
      ? assertAbsolutePath(bufferPath)
      : assertExplicitBufferPath(bufferPath);
  }

  if (policy === "legacy-claude") {
    return LEGACY_INLINE_COMMENT_BUFFER_PATH;
  }

  throw new InlineCommentPolicyError(
    "MISSING_BUFFER_PATH",
    `${policy} requires the caller to pass an explicit per-run buffer path`,
  );
}

function assertAbsolutePath(path: string): string {
  if (path === "" || !isAbsolute(path)) {
    throw new InlineCommentPolicyError(
      "MISSING_BUFFER_PATH",
      "the inline comment buffer path must be absolute",
    );
  }
  return path;
}

async function classifyComments(
  bodies: string[],
  plan: ClassificationPlan,
): Promise<boolean[] | null> {
  if (plan.kind === "none") {
    console.log(plan.reason);
    return null;
  }

  const prompt =
    CLASSIFICATION_PROMPT +
    bodies.map((b, i) => `${i + 1}. ${JSON.stringify(b)}`).join("\n");

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": plan.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(CLASSIFICATION_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.log(
        `Classification API returned ${res.status} — posting all unconfirmed comments`,
      );
      return null;
    }

    const data = (await res.json()) as {
      content: { type: string; text: string }[];
    };
    const text = data.content.find((c) => c.type === "text")?.text ?? "";
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) {
      console.log(
        "Could not parse classification response — posting all unconfirmed comments",
      );
      return null;
    }
    const parsed = JSON.parse(match[0]);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== bodies.length ||
      !parsed.every((v) => typeof v === "boolean")
    ) {
      console.log(
        "Classification response shape mismatch — posting all unconfirmed comments",
      );
      return null;
    }
    return parsed;
  } catch (e) {
    console.log(
      `Classification failed (${e instanceof Error ? e.message : String(e)}) — posting all unconfirmed comments`,
    );
    return null;
  }
}

async function postComment(
  octokit: ReturnType<typeof createOctokit>["rest"],
  owner: string,
  repo: string,
  pull_number: number,
  headSha: string,
  c: BufferedCommentRecord,
): Promise<boolean> {
  const params: Parameters<typeof octokit.rest.pulls.createReviewComment>[0] = {
    owner,
    repo,
    pull_number,
    body: redactSecrets(c.body),
    path: c.path,
    side: c.side || "RIGHT",
    commit_id: c.commit_id || headSha,
  };
  if (c.startLine) {
    params.start_line = c.startLine;
    params.start_side = c.side || "RIGHT";
    params.line = c.line;
  } else {
    params.line = c.line;
  }
  try {
    await octokit.rest.pulls.createReviewComment(params);
    return true;
  } catch (e) {
    console.log(
      `  failed ${c.path}:${c.line}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
}

export async function postBufferedInlineComments({
  context,
  githubToken,
  bufferPath,
  classificationPolicy = DEFAULT_INLINE_COMMENT_CLASSIFICATION_POLICY,
}: {
  context: GitHubContext;
  githubToken: string;
  /** Required by every non-legacy policy; never inferred from the environment. */
  bufferPath?: string;
  classificationPolicy?: InlineCommentClassificationPolicy;
}): Promise<void> {
  const policy = classificationPolicy;

  // Resolve credentials and the buffer path before reading anything. This is
  // the "reject before doing work" boundary for a misconfigured policy.
  const path = resolveBufferPath(policy, bufferPath);
  const plan = resolveClassificationPlan(policy);

  const read = readBufferedComments(path);
  if (read === null) {
    console.log("No buffered inline comments");
    return;
  }

  if (read.malformedLineCount > 0) {
    console.log(
      `  ${read.malformedLineCount} unparseable buffer line(s) kept untouched`,
    );
  }

  const { records, duplicates } = dedupeBufferedComments(read.records);
  if (duplicates > 0) {
    console.log(`  ${duplicates} duplicate buffered comment(s) ignored`);
  }

  if (records.length === 0) {
    console.log("No buffered inline comments");
    return;
  }

  console.log(`Found ${records.length} buffered inline comment(s)`);

  if (!isEntityContext(context) || !context.isPR) {
    core.warning(
      "The event is not for a pull request — cannot post buffered comments",
    );
    return;
  }
  const { owner, repo } = context.repository;

  // Partition: confirmed=false are never posted; the rest are candidates
  const neverPost = records.filter((c) => c.confirmed === false);
  const candidates = records.filter((c) => c.confirmed !== false);

  if (neverPost.length > 0) {
    console.log(`  ${neverPost.length} with confirmed=false — not posting`);
  }

  if (candidates.length === 0) {
    removeHandled([], neverPost, path);
    return;
  }

  // Classify candidates
  const verdicts = await classifyComments(
    candidates.map((c) => c.body),
    plan,
  );
  const toPost =
    verdicts === null
      ? candidates
      : candidates.filter((_, i) => verdicts[i] === true);
  const filtered =
    verdicts === null ? [] : candidates.filter((_, i) => verdicts[i] === false);

  if (verdicts === null && policy === "anthropic-classify") {
    core.warning(
      "Classification was unavailable — posting all unconfirmed buffered comments",
    );
  }

  if (filtered.length > 0) {
    core.warning(
      `${filtered.length} buffered comment(s) classified as test/probe — NOT posted:`,
    );
    for (const c of filtered) {
      console.log(
        `  [${c.path}:${c.line}] ${redactSecrets(c.body).slice(0, 120)}`,
      );
    }
  }

  if (toPost.length === 0) {
    removeHandled([], [...filtered, ...neverPost], path);
    console.log("No real comments to post");
    return;
  }

  const octokit = createOctokit(githubToken).rest;
  const pull_number = context.entityNumber;
  const pr = await octokit.pulls.get({ owner, repo, pull_number });
  const headSha = pr.data.head.sha;

  console.log(`Posting ${toPost.length} classified-as-real comment(s)`);
  const posted: BufferedCommentRecord[] = [];
  for (const c of toPost) {
    if (await postComment(octokit, owner, repo, pull_number, headSha, c)) {
      console.log(`  posted ${c.path}:${c.line}`);
      posted.push(c);
    }
  }
  console.log(`Posted ${posted.length}/${toPost.length}`);

  // Handled entries leave the buffer so a replay cannot post them again.
  // Failed posts stay for a retry, and unparseable lines are preserved.
  removeHandled(posted, [...filtered, ...neverPost], path);
}

function removeHandled(
  posted: readonly BufferedCommentRecord[],
  handled: readonly BufferedCommentRecord[],
  bufferPath: string,
): void {
  const matches = [...posted, ...handled];
  if (matches.length === 0) return;
  try {
    const { removed } = removeBufferedComments(matches, bufferPath);
    if (removed > 0) {
      console.log(`  removed ${removed} handled comment(s) from the buffer`);
    }
  } catch (error) {
    // The comments are already handled; a cleanup failure must be visible but
    // must not fail the step. The caller's dedupe still prevents re-posting
    // within this process.
    core.warning(
      `Failed to clean the inline comment buffer: ${redactSecrets(String(error))}`,
    );
  }
}
