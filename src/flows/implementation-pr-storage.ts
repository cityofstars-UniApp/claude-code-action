import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ImplementationResult } from "./implementation-result";

export type PrDescription = Required<ImplementationResult>;
export interface PrDescriptionReference {
  readonly artifactId: number;
  readonly runId: number;
  readonly digest: string;
}

export interface PrDescriptionStorage {
  save(description: PrDescription): Promise<PrDescriptionReference>;
  load(reference: PrDescriptionReference): Promise<PrDescription>;
}

const PAYLOAD_FILE = "pr-description.json";
const MAX_PAYLOAD_BYTES = 64 * 1024;
const SESSION_KEYS = [
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_RUNTIME_URL",
  "ACTIONS_RESULTS_URL",
] as const;

function digest(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function withArtifactSession<T>(
  runnerTemp: string,
  sessionPath: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const missing = () => new Error("The Host artifact session is unavailable.");
  if (sessionPath === undefined || !isAbsolute(sessionPath)) throw missing();
  const path = relative(runnerTemp, sessionPath);
  const [folder, file, extra] = path.split(sep);
  if (
    isAbsolute(path) ||
    !/^implementation-artifact-[A-Za-z0-9]+$/.test(folder ?? "") ||
    file !== "session.json" ||
    extra !== undefined
  )
    throw missing();
  const info = await lstat(sessionPath);
  if (!info.isFile() || info.size > 32 * 1024) throw missing();
  const session = JSON.parse(await readFile(sessionPath, "utf8")) as Partial<
    Record<(typeof SESSION_KEYS)[number], string>
  >;
  const previous = SESSION_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of SESSION_KEYS) {
    if (typeof session[key] !== "string" || !session[key]) throw missing();
  }
  try {
    for (const key of SESSION_KEYS) process.env[key] = session[key];
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export function createActionsPrDescriptionStorage(input: {
  readonly root: string;
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  readonly runId: string;
  readonly runnerTemp: string;
  readonly sessionPath?: string;
  readonly openClient?: () => Promise<
    Pick<
      import("@actions/artifact").DefaultArtifactClient,
      "uploadArtifact" | "downloadArtifact"
    >
  >;
}): PrDescriptionStorage {
  const openClient =
    input.openClient ??
    (async () => {
      const { DefaultArtifactClient } = await import("@actions/artifact");
      return new DefaultArtifactClient();
    });
  const runId = Number(input.runId);
  return {
    async save(description) {
      if (!Number.isSafeInteger(runId) || runId <= 0)
        throw new Error("Invalid workflow run ID");
      const dir = await mkdtemp(join(input.root, "pr-artifact-"));
      try {
        const content = JSON.stringify({ runId, ...description });
        if (Buffer.byteLength(content) > MAX_PAYLOAD_BYTES)
          throw new Error("PR description payload exceeds its limit");
        const path = join(dir, PAYLOAD_FILE);
        await writeFile(path, content, { mode: 0o600 });
        const { id } = await withArtifactSession(
          input.runnerTemp,
          input.sessionPath,
          async () =>
            await (
              await openClient()
            ).uploadArtifact(`implementation-pr-${randomUUID()}`, [path], dir),
        );
        if (id === undefined || !Number.isSafeInteger(id) || id <= 0)
          throw new Error("GitHub did not return an artifact ID");
        return { artifactId: id, runId, digest: digest(content) };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async load(reference) {
      const dir = await mkdtemp(join(input.root, "pr-artifact-"));
      try {
        await (
          await openClient()
        ).downloadArtifact(reference.artifactId, {
          path: dir,
          findBy: {
            token: input.token,
            workflowRunId: reference.runId,
            repositoryOwner: input.owner,
            repositoryName: input.repo,
          },
        });
        const content = await readFile(join(dir, PAYLOAD_FILE), "utf8");
        if (
          Buffer.byteLength(content) > MAX_PAYLOAD_BYTES ||
          digest(content) !== reference.digest
        ) {
          throw new Error(
            "Stored PR description did not match the tracked digest",
          );
        }
        const result = JSON.parse(content) as Partial<PrDescription> & {
          runId?: number;
        };
        if (
          result.runId !== reference.runId ||
          typeof result.prTitle !== "string" ||
          typeof result.prBody !== "string"
        )
          throw new Error("Stored PR description is invalid");
        return { prTitle: result.prTitle, prBody: result.prBody };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
