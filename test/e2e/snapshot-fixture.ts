import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { PreparedWorkflowSnapshot } from "../../src/flows/workflow-production-runtime";
import type { PrAgentReviewSnapshot } from "../../src/github/pr-agent-review";
import type { LocalScenario, ScenarioFile } from "./scenario";

const BASE_SHA = "b".repeat(40);
const HEAD_SHA = "a".repeat(40);

export async function prepareLocalSnapshot(input: {
  readonly root: string;
  readonly scenario: LocalScenario;
}): Promise<PreparedWorkflowSnapshot> {
  const snapshotRoot = join(input.root, "snapshot");
  const headPath = join(snapshotRoot, "workspace");
  const basePath = join(snapshotRoot, "base");
  const reviewPath = join(snapshotRoot, "review");
  await mkdir(headPath, { recursive: true, mode: 0o700 });
  await writeFiles(headPath, input.scenario.headFiles);
  if (input.scenario.flow === "comment") {
    await makeReadOnly(headPath);
    await chmod(snapshotRoot, 0o555);
    return Object.freeze({
      snapshot: Object.freeze({
        id: digest("comment-snapshot"),
        headPath,
      }),
      snapshotRoot,
      repositoryId: 1,
      repositoryFullName: input.scenario.context.repository.full_name,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      diffDigest: digest(""),
    });
  }

  await mkdir(basePath, { recursive: true, mode: 0o700 });
  await writeFiles(basePath, input.scenario.baseFiles ?? []);
  await mkdir(reviewPath, { recursive: true, mode: 0o700 });
  const diff = input.scenario.diff ?? "";
  await writeFile(join(reviewPath, "changes.diff"), diff, { mode: 0o600 });
  const files = input.scenario.reviewFiles ?? [];
  const lineRanges = Object.freeze(
    Object.fromEntries(
      files.map((file) => [
        file.path,
        Object.freeze(
          file.lineRanges.map((range) => Object.freeze({ ...range })),
        ),
      ]),
    ),
  );
  const reviewSnapshot: PrAgentReviewSnapshot = {
    version: 1,
    kind: "review",
    contextMode: "repository",
    repository: {
      id: 1,
      fullName: input.scenario.context.repository.full_name,
    },
    headRepository: {
      id: 1,
      fullName: input.scenario.context.repository.full_name,
    },
    number: input.scenario.context.entityNumber,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    expectedChangedFiles: files.length,
    mentionThreadCommentId: null,
    title: "Local fixture review",
    body: "Local fixture review body",
    prompt: "Review this local fixture pull request.",
    diff,
    diffBytes: Buffer.byteLength(diff, "utf8"),
    files: files.map((file) =>
      Object.freeze({
        path: file.path,
        previousPath: file.previousPath ?? null,
        status: file.status,
        patch: file.patch ?? null,
        lineRanges: file.lineRanges,
      }),
    ),
    lineRanges,
  };
  await makeReadOnly(join(headPath));
  await makeReadOnly(basePath);
  await makeReadOnly(reviewPath);
  await chmod(snapshotRoot, 0o555);
  return Object.freeze({
    snapshot: Object.freeze({
      id: digest(`review\0${HEAD_SHA}\0${BASE_SHA}`),
      headPath,
      basePath,
      diffPath: reviewPath,
    }),
    snapshotRoot,
    sourceSnapshot: reviewSnapshot,
    reviewSnapshot,
    repositoryId: 1,
    repositoryFullName: input.scenario.context.repository.full_name,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    diffDigest: digest(diff),
  });
}

async function writeFiles(
  root: string,
  files: readonly ScenarioFile[],
): Promise<void> {
  for (const file of files) {
    const target = join(root, ...file.path.split("/"));
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, file.content, { mode: file.mode ?? 0o600 });
  }
}

async function makeReadOnly(root: string): Promise<void> {
  const { readdir, stat } = await import("node:fs/promises");
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const info = await stat(current);
    if (info.isDirectory()) {
      for (const entry of await readdir(current)) {
        pending.push(join(current, entry));
      }
      await chmod(current, 0o555);
    } else {
      await chmod(current, 0o444);
    }
  }
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}
