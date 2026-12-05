/**
 * Local harness for the real outer entry point (`src/entrypoints/run.ts`).
 *
 * Each scenario runs in its own process, started by
 * `test/fixtures/agent-entrypoint/worker.ts`, with:
 * - `cwd` = a throwaway checkout, so the config restore, git auth and session
 *   guard act on that checkout and never on this repository;
 * - a complete, explicit environment (nothing inherited), with private
 *   `HOME`/`USERPROFILE` and `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` pointing at
 *   throwaway files, so no git command can write a user configuration;
 * - `GIT_CEILING_DIRECTORIES` set to the scenario temp root, so git never walks
 *   above the throwaway checkout/harness root looking for a repository;
 * - a loopback GitHub REST stand-in; the worker refuses any other outbound
 *   request before the entry point is imported.
 *
 * The worker injects the host-owned collaborators only: a branded trusted host
 * and a fake `AgentBackend`. The runner is the real `createAgentRunner()`, so
 * run directories, events, the result manifest and cleanup are production
 * code. No model, CLI, OIDC or remote runner is contacted.
 *
 * Isolation regressions (kept in this file, not in production code):
 * - A checkout-free scenario still reaches the production git configuration
 *   path, which runs `git config user.name` / `git remote set-url origin` and
 *   deliberately continues when git fails. When the OS temp directory pointed
 *   inside this repository (`node_modules/verify-final-* /iso/tmp`), the
 *   workspace had no `.git`, so git discovered this repository's `.git` by
 *   walking up and wrote it: `origin` became the loopback bot URL and a bot
 *   identity was added. Nothing failed loudly. The harness now sets
 *   `GIT_CEILING_DIRECTORIES` both for the worker and for the helper `git`
 *   calls, and the regression tests below put the temp root back under
 *   `node_modules` (and above a disposable nested parent repository) and
 *   assert those git configs are byte-identical. The repository config is never
 *   used as the negative control.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { createHash } from "crypto";
import { homedir, tmpdir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";

import {
  collectActionInputs,
  requiresTrustedHostContext,
} from "../base-action/src/action-inputs";
import { BACKEND_CANDIDATES } from "../base-action/src/backends/registry";
import { parseGitHubContext } from "../src/github/context";
import { hasRepositoryCredentials } from "../src/entrypoints/run";
import {
  AgentRunCancelledError,
  DISTRIBUTION_PACKAGE_ROOT,
  executeAgentContract,
} from "../src/agent-execution";
import type { AgentContractExecution } from "../src/agent-execution";
import {
  createTrustedHostContext,
  parseTrustedHostPolicy,
} from "../base-action/src/contracts";

/* --------------------------------------------------------------------------
 * Loopback GitHub API
 * ------------------------------------------------------------------------ */

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
}

let requests: RecordedRequest[] = [];
let actorPermission: "write" | "read" = "write";
let otherPermission: "write" | "read" = "write";
let currentActor = "writer";
let responseDelayMs = 0;
let responseDelayPaths: readonly string[] = [];
let unexpectedResponses = 0;
let checkoutSha = "0".repeat(40);
let nextCommentId = 1000;
const prHead = "a".repeat(40);
const prBase = "b".repeat(40);
const prRepo = {
  id: 1,
  full_name: "o/r",
  name: "r",
  owner: { login: "o" },
};
let managedPrApi = false;
let movePrHeadAtPublication = false;
let prReads = 0;
let reviews: unknown[] = [];
const issueComments = new Map<
  number,
  { id: number; body: string; user: { login: string; type: string } }
>();

const issueGraphqlData = () => ({
  title: "Task",
  body: "please do the task",
  author: { __typename: "User", login: currentActor },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  lastEditedAt: null,
  state: "OPEN",
  labels: { nodes: [] },
  comments: { nodes: [] },
});

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname);
    requests.push({ method: request.method, path: url.pathname });
    if (
      responseDelayMs > 0 &&
      (responseDelayPaths.length === 0 ||
        responseDelayPaths.some((path) => url.pathname.startsWith(path)))
    ) {
      await Bun.sleep(responseDelayMs);
    }

    if (pathname === "/graphql" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        query?: unknown;
      };
      const query = typeof body.query === "string" ? body.query : "";
      if (query.includes("user(login:")) {
        return Response.json({ data: { user: { name: null } } });
      }
      return Response.json({
        data: { repository: { issue: issueGraphqlData() } },
      });
    }

    const user = pathname.match(/^\/users\/([^/]+)$/);
    if (user) {
      return Response.json({ login: user[1], type: "User" });
    }
    const permission = pathname.match(
      /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/,
    );
    if (permission) {
      const login = permission[1]!;
      return Response.json({
        permission: login === currentActor ? actorPermission : otherPermission,
        user: { login },
      });
    }
    const repository = pathname.match(/^\/repos\/o\/r$/);
    if (repository && request.method === "GET") {
      return Response.json({ default_branch: "main", private: false });
    }
    const ref = pathname.match(/^\/repos\/o\/r\/git\/ref\/(.+)$/);
    if (ref && request.method === "GET") {
      return Response.json({ object: { sha: checkoutSha, type: "commit" } });
    }
    const createComment = pathname.match(
      /^\/repos\/o\/r\/issues\/\d+\/comments$/,
    );
    if (createComment && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        body?: unknown;
      };
      const comment = {
        id: nextCommentId++,
        body: typeof body.body === "string" ? body.body : "",
        user: { login: "codex-bot", type: "Bot" },
      };
      issueComments.set(comment.id, comment);
      return Response.json(comment);
    }
    const issueComment = pathname.match(
      /^\/repos\/o\/r\/issues\/comments\/(\d+)$/,
    );
    if (issueComment) {
      const id = Number(issueComment[1]);
      let comment = issueComments.get(id);
      if (!comment) {
        comment = { id, body: "", user: { login: "codex-bot", type: "Bot" } };
        issueComments.set(id, comment);
      }
      if (request.method === "GET") return Response.json(comment);
      if (request.method === "PATCH") {
        const body = (await request.json().catch(() => ({}))) as {
          body?: unknown;
        };
        comment = {
          ...comment,
          body: typeof body.body === "string" ? body.body : comment.body,
        };
        issueComments.set(id, comment);
        return Response.json(comment);
      }
    }
    const comparison = pathname.match(/^\/repos\/o\/r\/compare\/(.+)$/);
    if (comparison && request.method === "GET") {
      return Response.json({
        total_commits: 1,
        files: [{ filename: "managed-check.txt" }],
      });
    }
    // A pull request whose head is a fork: the fork refusal looks this up
    // before it will skip the run.
    const pull = pathname.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/);
    if (pull) {
      if (managedPrApi) {
        prReads++;
        const head =
          movePrHeadAtPublication && prReads >= 3 ? "c".repeat(40) : prHead;
        return Response.json({
          number: 7,
          state: "open",
          merged: false,
          title: "PR fixture",
          body: "PR body",
          head: { sha: head, repo: prRepo },
          base: { sha: prBase, repo: prRepo },
        });
      }
      return Response.json({
        head: { repo: { id: 2, full_name: "outsider/r" } },
        base: { repo: { id: 1, full_name: "o/r" } },
      });
    }
    if (
      managedPrApi &&
      pathname === "/repos/o/r/pulls/7/files" &&
      request.method === "GET"
    ) {
      return Response.json([
        {
          filename: "fixture.ts",
          patch: "@@ -1 +1 @@\n-old\n+new",
          status: "modified",
        },
      ]);
    }
    if (
      managedPrApi &&
      pathname === "/repos/o/r/pulls/7/reviews" &&
      request.method === "POST"
    ) {
      reviews.push(await request.json());
      return Response.json({ id: 1 });
    }
    unexpectedResponses += 1;
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});

const apiUrl = `http://127.0.0.1:${server.port}`;
const workerPath = join(import.meta.dir, "fixtures/agent-entrypoint/worker.ts");

/* --------------------------------------------------------------------------
 * Isolation assertion
 *
 * A harness run may only touch its own temporary checkout. These files — the
 * ones the action would rewrite, the repository's git config and the user's
 * git config — are hashed before the first scenario and re-hashed afterwards.
 * Only names and states are ever reported, never contents.
 * ------------------------------------------------------------------------ */

const repositoryRoot = join(import.meta.dir, "..");

const protectedFiles: ReadonlyArray<{ label: string; path: string }> = [
  ...[
    "action.yml",
    "CLAUDE.md",
    ".npmrc",
    "bunfig.toml",
    ".claude/settings.json",
    ".claude/commands/commit-and-pr.md",
    ".claude/commands/review-pr.md",
    ".claude/agents/code-quality-reviewer.md",
    ".claude/agents/documentation-accuracy-reviewer.md",
    ".claude/agents/performance-reviewer.md",
    ".claude/agents/security-code-reviewer.md",
    ".claude/agents/test-coverage-reviewer.md",
  ].map((path) => ({ label: path, path: join(repositoryRoot, path) })),
  {
    label: "<repository>/.git/config",
    path: join(repositoryRoot, ".git", "config"),
  },
  { label: "the user git configuration", path: join(homedir(), ".gitconfig") },
];

function digestFile(path: string): string {
  if (!existsSync(path)) return "absent";
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function protectedSnapshot(): Map<string, string> {
  return new Map(
    protectedFiles.map((file) => [file.label, digestFile(file.path)]),
  );
}

const protectedBaseline = protectedSnapshot();

/** Names the changed files and whether they existed; never their contents. */
function changedProtectedFiles(): string[] {
  const changed: string[] = [];
  for (const file of protectedFiles) {
    const before = digestFile(file.path);
    if (protectedBaseline.get(file.label) === before) continue;
    changed.push(
      `${file.label} (${protectedBaseline.get(file.label) === "absent" ? "absent" : "present"} before, ${before === "absent" ? "absent" : "present"} after)`,
    );
  }
  return changed;
}

/* --------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------ */

interface ManagedCallRecord {
  readonly backend: "claude" | "codex" | "codebuddy";
  readonly profile: "read-only" | "workspace-write";
  readonly cwd: string;
  readonly tempRoot: string;
  readonly prompt: string;
  readonly wrote: string[];
  readonly initialFiles: string[];
  readonly gitTokenExported: boolean;
  readonly checked?: string;
}

interface ManagedScenario {
  readonly finalText?: string;
  readonly edits?: readonly { path: string; contents: string }[];
  readonly check?: { path: string; expected: string };
  readonly throwManagedError?: boolean;
}

interface HarnessOptions {
  readonly inputs?: Readonly<Record<string, string>>;
  readonly eventName?: string;
  readonly payload?: Record<string, unknown>;
  readonly actor?: string;
  readonly behaviour?: "success" | "failure" | "cancel" | "hang";
  readonly cancel?: "registration" | "timer" | "execute";
  readonly cancelDelayMs?: number;
  readonly withHost?: boolean;
  readonly qualify?: boolean;
  readonly permission?: "write" | "read";
  readonly otherPermission?: "write" | "read";
  readonly agentConfig?: Record<string, unknown>;
  readonly promptText?: string;
  readonly gitCheckout?: boolean;
  readonly responseDelayMs?: number;
  /** Delay only these path prefixes; omitted delays every request. */
  readonly responseDelayPaths?: readonly string[];
  /**
   * Parent directory for the scenario temp root. Defaults to the OS temp
   * directory; the isolation regression tests use a directory inside this
   * repository to prove that git discovery cannot escape the scenario root.
   */
  readonly tempParent?: string;
  /** Extra child environment, for inputs read outside the collected snapshot. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Leave the job token unset, so the run has no repository credentials. */
  readonly omitJobToken?: boolean;
  /** Inject a managed model result that edits the isolated task workspace. */
  readonly managed?: ManagedScenario;
}

interface HarnessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputs: Record<string, string>;
  readonly summary: string;
  readonly errors: string[];
  readonly backendCalls: string[];
  readonly aborted: boolean;
  readonly completed: boolean;
  readonly childCwd: string;
  readonly runDir: string;
  readonly workspace: string;
  readonly base: string;
  readonly home: string;
  readonly remote: string;
  readonly guardProbes: Record<string, boolean>;
  readonly managedCalls: ManagedCallRecord[];
}

function readOutputs(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const outputs: Record<string, string> = {};
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const header = /^([A-Za-z0-9_-]+)<<(.+)$/.exec(lines[index] ?? "");
    if (!header) continue;
    const name = header[1]!;
    const delimiter = header[2]!;
    const value: string[] = [];
    for (index += 1; index < lines.length; index++) {
      if (lines[index] === delimiter) break;
      value.push(lines[index] ?? "");
    }
    outputs[name] = value.join("\n");
  }
  return outputs;
}

/**
 * Runs one git command with an explicit cwd, isolated configuration and a
 * discovery ceiling.
 *
 * `ceiling` is the scenario temp root. `GIT_CEILING_DIRECTORIES` stops git from
 * walking above it while looking for a repository, so a command run in a
 * checkout-free workspace fails as "not a repository" instead of silently
 * writing an enclosing repository's config (the harness temp root can live
 * under this repository, e.g. when TEMP points at node_modules/verify-final-*).
 * The same ceiling is set for the worker process.
 */
function git(
  args: string[],
  cwd: string,
  home: string,
  ceiling: string,
): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      GIT_CONFIG_SYSTEM: join(home, "gitconfig-system"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CEILING_DIRECTORIES: ceiling,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "harness",
      GIT_AUTHOR_EMAIL: "harness@example.invalid",
      GIT_COMMITTER_NAME: "harness",
      GIT_COMMITTER_EMAIL: "harness@example.invalid",
    },
  }).trimEnd();
}

/**
 * The action rewrites `origin` to an authenticated HTTPS URL before restoring
 * config. This isolated global config rewrites that exact URL back to the local
 * bare repository, so no request leaves the machine.
 */
const authenticatedOrigin = `https://x-access-token:harness-token@127.0.0.1:${server.port}/o/r.git`;

function writeGlobalConfig(home: string, origin: string | null): void {
  let content = "";
  if (origin !== null) {
    content +=
      `[url "file:///${origin.replaceAll("\\", "/")}"]\n` +
      `\tinsteadOf = ${authenticatedOrigin}\n`;
  }
  content +=
    // Only the local repository may be used. If the rewrite above ever failed
    // to match, git refuses instead of reaching the network.
    "[protocol]\n" +
    "\tallow = never\n" +
    '[protocol "file"]\n' +
    "\tallow = always\n" +
    "[safe]\n" +
    "\tbareRepository = explicit\n";
  writeFileSync(join(home, ".gitconfig"), content);
  writeFileSync(join(home, "gitconfig-system"), "");
}

/** A local-only checkout: `origin` is a bare repository beside the workspace. */
function initGitCheckout(base: string, workspace: string, home: string): void {
  const origin = join(base, "origin.git");
  // `base` is the ceiling for every helper command: git may create/use the
  // repositories below it but must never discover one above it.
  git(["init", "--bare", "-b", "main", origin], base, home, base);
  git(["init", "-b", "main"], workspace, home, base);
  writeFileSync(join(workspace, "README.md"), "base\n");
  git(["add", "README.md"], workspace, home, base);
  git(["commit", "-m", "base"], workspace, home, base);
  git(["remote", "add", "origin", origin], workspace, home, base);
  git(["push", "origin", "main"], workspace, home, base);
  checkoutSha = git(["rev-parse", "HEAD"], workspace, home, base);
  writeGlobalConfig(home, origin);
  // A pull request can add these; the restore must remove them before any
  // backend or hook reads them.
  mkdirSync(join(workspace, ".claude"));
  writeFileSync(
    join(workspace, ".claude", "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [] }] } }),
  );
}

const issuePayloadFor = (actor: string): Record<string, unknown> => ({
  action: "opened",
  issue: {
    number: 7,
    title: "Task",
    body: "please do the task",
    user: { login: actor, type: "User" },
  },
  repository: { default_branch: "main", private: false },
  sender: { login: actor },
});

const issueCommentPayload = (
  actor: string,
  comment: string,
): Record<string, unknown> => ({
  action: "created",
  issue: {
    number: 7,
    title: "Task",
    body: "body",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  comment: {
    id: 1,
    body: comment,
    user: { login: actor, type: "User" },
    created_at: "2026-01-02T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  },
  repository: { default_branch: "main", private: false },
  sender: { login: actor },
});

const pullRequestPayload = (author: string): Record<string, unknown> => ({
  action: "opened",
  pull_request: {
    number: 7,
    title: "Task",
    body: "please do the task",
    user: { login: author, type: "User" },
    head: { ref: "feature", sha: prHead, repo: prRepo },
    base: { ref: "main", sha: prBase, repo: prRepo },
  },
  repository: { default_branch: "main", private: false },
  sender: { login: author },
});

/** A pull request whose head is a fork, optionally in a private repository. */
const forkPullRequestPayload = (
  isPrivate: boolean,
): Record<string, unknown> => ({
  action: "opened",
  pull_request: {
    number: 7,
    title: "Task",
    body: "please do the task",
    user: { login: "outsider", type: "User" },
    head: { ref: "feature", repo: { id: 2, full_name: "outsider/r" } },
    base: { ref: "main", repo: { id: 1, full_name: "o/r" } },
  },
  repository: { default_branch: "main", private: isPrivate },
  sender: { login: "outsider" },
});

/** An issue comment on a pull request whose head is a fork. */
const forkCommentPayload = (): Record<string, unknown> => ({
  action: "created",
  issue: {
    number: 7,
    title: "Task",
    body: "body",
    pull_request: { url: "https://example.invalid/pulls/7" },
  },
  comment: {
    id: 1,
    body: "@claude please fix",
    user: { login: "writer", type: "User" },
  },
  repository: { default_branch: "main", private: false },
  sender: { login: "writer" },
});

function forkContext(isPrivate: boolean) {
  return parseGitHubContext({
    eventName: "pull_request",
    payload: forkPullRequestPayload(isPrivate),
    repo: { owner: "o", repo: "r" },
    actor: "outsider",
    env: { GITHUB_RUN_ID: "1" },
  });
}

let tempDirs: string[] = [];

async function runHarness(
  options: HarnessOptions = {},
): Promise<HarnessResult> {
  requests = [];
  unexpectedResponses = 0;
  actorPermission = options.permission ?? "write";
  otherPermission = options.otherPermission ?? "write";
  responseDelayMs = options.responseDelayMs ?? 0;
  responseDelayPaths = options.responseDelayPaths ?? [];
  checkoutSha = "0".repeat(40);
  issueComments.clear();
  nextCommentId = 1000;

  const base = mkdtempSync(
    join(options.tempParent ?? tmpdir(), "agent-entrypoint-"),
  );
  tempDirs.push(base);
  const workspace = join(base, "workspace");
  const home = join(base, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  writeGlobalConfig(home, null);

  const outputFile = join(base, "output");
  const summaryFile = join(base, "summary");
  const envFile = join(base, "github-env");
  const pathFile = join(base, "github-path");
  for (const file of [outputFile, summaryFile, envFile, pathFile]) {
    writeFileSync(file, "");
  }

  const eventName = options.eventName ?? "issues";
  const actor = options.actor ?? "writer";
  currentActor = actor;
  const promptText = options.promptText ?? "do the task";

  if (options.gitCheckout === true) {
    initGitCheckout(base, workspace, home);
  }

  const inputOverrides: Record<string, string> = { ...options.inputs };
  if (options.agentConfig !== undefined) {
    const configPath = join(workspace, "agent-config.json");
    writeFileSync(configPath, JSON.stringify(options.agentConfig));
    inputOverrides.agent_config ??= configPath;
  }

  const inputEnv = collectActionInputs({
    RUNNER_TEMP: base,
    GITHUB_WORKSPACE: workspace,
    PROMPT: promptText,
    ...Object.fromEntries(
      Object.entries(inputOverrides).map(([name, value]) => [
        `INPUT_${name.toUpperCase()}`,
        value,
      ]),
    ),
  });

  // The production entry point reads the event from the runner's event file and
  // the repository/actor from the environment, exactly as in a job.
  const eventPath = join(base, "event.json");
  const payload =
    options.payload ??
    (eventName === "issues"
      ? issuePayloadFor(actor)
      : eventName === "issue_comment"
        ? issueCommentPayload(actor, "@claude please fix")
        : pullRequestPayload(actor));
  writeFileSync(eventPath, JSON.stringify(payload));

  const scenarioPath = join(base, "scenario.json");
  const resultPath = join(base, "result.json");
  writeFileSync(
    scenarioPath,
    JSON.stringify({
      behaviour: options.behaviour ?? "success",
      cancel: options.cancel,
      cancelDelayMs: options.cancelDelayMs,
      host:
        options.withHost === false
          ? null
          : { workspaceRoot: workspace, tempRoot: base },
      qualify: options.qualify !== false,
      privateStorage: "host-verified",
      managed: options.managed,
      loopbackOrigin: apiUrl,
    }),
  );

  // A complete, explicit environment: nothing is inherited from the test
  // process, so no user or repository setting can leak into the child.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: base,
    TEMP: base,
    TMP: base,
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_SYSTEM: join(home, "gitconfig-system"),
    GIT_CONFIG_NOSYSTEM: "1",
    // The workspace may have no `.git` of its own (no checkout scenario), and
    // `base` can sit under this repository when the OS temp directory does.
    // The ceiling makes git stop at the scenario root instead of discovering
    // and rewriting an enclosing repository's config.
    GIT_CEILING_DIRECTORIES: base,
    GIT_TERMINAL_PROMPT: "0",
    RUNNER_TEMP: base,
    GITHUB_WORKSPACE: workspace,
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    GITHUB_ENV: envFile,
    GITHUB_PATH: pathFile,
    GITHUB_API_URL: apiUrl,
    GITHUB_GRAPHQL_URL: apiUrl,
    GITHUB_SERVER_URL: apiUrl,
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_ACTOR: actor,
    GITHUB_RUN_ID: "1",
    ...(options.omitJobToken === true
      ? {}
      : { DEFAULT_WORKFLOW_TOKEN: "harness-token" }),
    DISPLAY_REPORT: "true",
    CLASSIFY_INLINE_COMMENTS: "false",
    PROMPT: promptText,
    NO_PROXY: "*",
    no_proxy: "*",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    ...options.extraEnv,
    ...Object.fromEntries(Object.entries(inputEnv)),
  };

  const child = Bun.spawn(
    [process.execPath, "run", workerPath, scenarioPath, resultPath],
    { cwd: workspace, env, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  const errors = stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("::error::"))
    .map((line) => line.slice("::error::".length));
  const result = existsSync(resultPath)
    ? (JSON.parse(readFileSync(resultPath, "utf8")) as {
        calls: string[];
        aborted: boolean;
        cwd: string;
        guardProbes: Record<string, boolean>;
        managedCalls?: ManagedCallRecord[];
      })
    : undefined;

  return {
    exitCode,
    stdout,
    stderr,
    outputs: readOutputs(outputFile),
    summary: readFileSync(summaryFile, "utf8"),
    errors,
    backendCalls: result?.calls ?? [],
    aborted: result?.aborted ?? false,
    completed: stdout.includes("ENTRYPOINT-COMPLETED"),
    childCwd: result?.cwd ?? "",
    runDir: join(base, "agent-runs"),
    workspace,
    base,
    home,
    remote: join(base, "origin.git"),
    guardProbes: result?.guardProbes ?? {},
    managedCalls: result?.managedCalls ?? [],
  };
}

function remoteBranches(result: HarnessResult): string[] {
  return git(
    [
      "--git-dir",
      result.remote,
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
    ],
    result.base,
    result.home,
    result.base,
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function remoteFile(
  result: HarnessResult,
  branch: string,
  path: string,
): string {
  return git(
    ["--git-dir", result.remote, "show", `${branch}:${path}`],
    result.base,
    result.home,
    result.base,
  );
}

beforeEach(() => {
  requests = [];
  managedPrApi = false;
  movePrHeadAtPublication = false;
  prReads = 0;
  reviews = [];
});

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
  responseDelayMs = 0;
  currentActor = "writer";
});

const agentConfig = {
  schemaVersion: 1,
  policy: { profile: "read-only" },
};

const contractInputs = (extra: Record<string, string> = {}) => ({
  agent_backend: "codex",
  ...extra,
});

const managedInputs = (extra: Record<string, string> = {}) => ({
  agent_backend: "codex",
  managed_cli: "true",
  install_policy: "managed",
  agent_args: "[]",
  execution_format: "normalized-v1",
  capture_native_output: "false",
  ...extra,
});

describe("managed pull request delivery", () => {
  const report = (line = 1) =>
    JSON.stringify({
      summary: "Review complete.",
      findings: [{ path: "fixture.ts", line, body: "Check this change." }],
    });

  const review = (options: HarnessOptions = {}) => {
    managedPrApi = true;
    return runHarness({
      eventName: "pull_request",
      inputs: managedInputs({ managed_pr: "review" }),
      managed: { finalText: report() },
      withHost: false,
      gitCheckout: false,
      promptText: "",
      ...options,
    });
  };

  for (const backend of ["claude", "codex", "codebuddy"] as const) {
    test(`publishes a host-only COMMENT review for ${backend}`, async () => {
      const result = await review({
        inputs: managedInputs({
          agent_backend: backend,
          managed_pr: "review",
        }),
      });
      expect(result.errors).toEqual([]);
      expect(result.managedCalls).toHaveLength(1);
      expect(result.managedCalls[0]).toMatchObject({
        backend,
        profile: "read-only",
        initialFiles: [],
        gitTokenExported: false,
      });
      expect(result.managedCalls[0]?.prompt).toContain("+new");
      expect(result.outputs.branch_name ?? "").toBe("");
      expect(reviews).toEqual([
        expect.objectContaining({ event: "COMMENT", commit_id: prHead }),
      ]);
      expect(requests.filter(({ method }) => method !== "GET")).toEqual([
        { method: "POST", path: "/repos/o/r/pulls/7/reviews" },
      ]);
    });
  }

  test("reuses the mention trigger and publishes a conversation reply", async () => {
    const payload = issueCommentPayload("writer", "@agent explain this PR");
    Object.assign(payload.issue as object, { pull_request: {} });
    const result = await review({
      eventName: "issue_comment",
      payload,
      extraEnv: { TRIGGER_PHRASE: "@agent" },
      inputs: managedInputs({ managed_pr: "mention" }),
    });
    expect(result.errors).toEqual([]);
    expect(result.managedCalls[0]?.prompt).toContain("@agent explain this PR");
    expect(reviews).toHaveLength(0);
    expect(requests.filter(({ method }) => method === "POST")).toEqual([
      { method: "POST", path: "/repos/o/r/issues/7/comments" },
    ]);
    const reply = [...issueComments.values()].find(
      (comment) => comment.user.login === "codex-bot",
    );
    expect(reply?.body).toContain(
      "<!-- agent-pr-review kind=mention head_sha=" + prHead + " -->",
    );
  });

  test("does not publish an invalid result or one for a changed head", async () => {
    const invalid = await review({ managed: { finalText: report(200) } });
    expect(invalid.errors).toHaveLength(1);
    expect(reviews).toHaveLength(0);

    prReads = 0;
    movePrHeadAtPublication = true;
    const stale = await review();
    expect(stale.errors).toHaveLength(1);
    expect(reviews).toHaveLength(0);
    expect(stale.summary).toContain("## Host publication");
    expect(stale.summary).toContain("- Status: stale");
    const staged = JSON.parse(
      readFileSync(
        join(stale.outputs.diagnostic_dir!, "publication.json"),
        "utf8",
      ),
    );
    expect(staged).toMatchObject({
      status: "stale",
      phase: "publish",
      errorCode: "PUBLICATION_ERROR",
    });
  });

  test("does not publish failed or cancelled model runs", async () => {
    const failed = await review({ behaviour: "failure" });
    expect(failed.outputs.run_status).toBe("failure");
    const cancelled = await review({ cancel: "execute" });
    expect(cancelled.outputs.run_status).toBe("cancelled");
    expect(reviews).toHaveLength(0);
  });

  test("blocks read-only actors, forks, and pull_request_target", async () => {
    const readOnly = await review({ permission: "read" });
    expect(readOnly.errors.join()).toContain("does not have write permissions");
    expect(readOnly.managedCalls).toHaveLength(0);
    const fork = await review({ payload: forkPullRequestPayload(false) });
    expect(fork.managedCalls).toHaveLength(0);
    const target = await review({ eventName: "pull_request_target" });
    expect(target.errors).toHaveLength(1);
    expect(target.managedCalls).toHaveLength(0);
    expect(reviews).toHaveLength(0);
  });
});

/* --------------------------------------------------------------------------
 * Contract selection and refusals
 * ------------------------------------------------------------------------ */

describe("agent contract selection", () => {
  test("the engine derives its distribution root from its own location", () => {
    // Not the cwd, not an input and not an environment value: the root is the
    // engine repository that owns the unified dependency layout.
    expect(isAbsolute(DISTRIBUTION_PACKAGE_ROOT)).toBe(true);
    expect(DISTRIBUTION_PACKAGE_ROOT).toBe(resolve(import.meta.dir, ".."));

    const manifest = JSON.parse(
      readFileSync(join(DISTRIBUTION_PACKAGE_ROOT, "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      const candidate = BACKEND_CANDIDATES[backend];
      expect(manifest.dependencies?.[candidate.sdkPackage]).toBe(
        candidate.sdkVersion,
      );
    }
  });

  test("keeps legacy Claude inputs on the legacy path", () => {
    expect(
      requiresTrustedHostContext(
        collectActionInputs({
          PROMPT: "do the task",
          INPUT_AGENT_BACKEND: "claude",
          INPUT_INSTALL_POLICY: "auto",
          INPUT_AGENT_ARGS: "[]",
          INPUT_EXECUTION_FORMAT: "auto",
          INPUT_CAPTURE_NATIVE_OUTPUT: "false",
        }),
      ),
    ).toBe(false);
    expect(
      requiresTrustedHostContext(
        collectActionInputs({ INPUT_AGENT_BACKEND: "codex" }),
      ),
    ).toBe(true);
  });

  test("refuses a candidate without a trusted host", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      withHost: false,
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("UNSUPPORTED_POLICY");
    expect(result.errors[0]).toContain("trusted host");
    expect(result.backendCalls).toEqual([]);
    expect(existsSync(result.runDir)).toBe(false);
    expect(result.outputs.result_file).toBeUndefined();
    expect(result.outputs.run_status).toBeUndefined();
    expect(result.summary).toBe("");
  });

  test("refuses the agent contract for tag mode before prepare", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      eventName: "issue_comment",
      // Tag mode derives its prompt from the comment, not from `PROMPT`.
      promptText: "",
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("UNSUPPORTED_CAPABILITY");
    expect(result.backendCalls).toEqual([]);
    expect(requests.some((request) => request.method !== "GET")).toBe(false);
  });

  test("refuses a candidate the registry has not qualified", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      qualify: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("UNSUPPORTED_CAPABILITY");
    expect(result.errors[0]).toContain("No verified codex implementation");
    expect(result.backendCalls).toEqual([]);
    expect(existsSync(result.runDir)).toBe(false);
  });

  test("refuses a request without an explicit policy profile", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
    });

    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("INVALID_INPUT");
    expect(result.backendCalls).toEqual([]);
    expect(existsSync(result.runDir)).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Execution
 * ------------------------------------------------------------------------ */

describe("agent contract execution", () => {
  test("publishes normalized outputs and a safe summary on success", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.backendCalls).toEqual(["prepare", "execute"]);
    expect(result.childCwd.toLowerCase()).toBe(result.workspace.toLowerCase());
    expect(result.outputs.conclusion).toBe("success");
    expect(result.outputs.backend).toBe("codex");
    expect(result.outputs.run_status).toBe("success");
    expect(result.outputs.session_id).toBe("session-1");

    const resultFile = result.outputs.result_file!;
    const eventsFile = result.outputs.events_file!;
    expect(resultFile).toBeDefined();
    expect(eventsFile).toBeDefined();
    expect(result.outputs.execution_file).toBe(resultFile);
    expect(existsSync(resultFile)).toBe(true);
    expect(existsSync(eventsFile)).toBe(true);

    const outcome = JSON.parse(readFileSync(resultFile, "utf8"));
    expect(outcome.backend).toBe("codex");
    expect(outcome.status).toBe("success");
    expect(outcome.conclusion).toBe("success");
    expect(outcome.artifacts.resultFile).toBe(resultFile);

    const events = readFileSync(eventsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events[0].kind).toBe("run.started");
    expect(events.at(-1).kind).toBe("run.finished");
    expect(events.some((event) => event.kind === "message")).toBe(true);

    // The normalized report reads the manifest by run id; it does not use the
    // legacy Turn[] reader and reports unknown cost instead of zero.
    expect(result.summary).toContain("## Codex Report");
    expect(result.summary).toContain("**Status:** ✅ Success");
    expect(result.summary).toContain("**Backend:** `codex`");
    expect(result.summary).toContain("**Cost:** unknown");
    expect(result.summary).not.toContain("$0.0000");
    expect(result.summary).not.toContain("Claude Code Report");

    // The agent contract does not write the legacy fixed execution file.
    expect(
      existsSync(join(result.workspace, "claude-execution-output.json")),
    ).toBe(false);
    expect(unexpectedResponses).toBe(0);
    expect(
      requests.every(
        (request) =>
          request.path.startsWith("/users/") ||
          request.path.includes("/collaborators/"),
      ),
    ).toBe(true);
  });

  test("fails the step and the report for a failed run", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      behaviour: "failure",
    });

    expect(result.exitCode).toBe(1);
    expect(result.backendCalls).toEqual(["prepare", "execute"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("failure");
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.outputs.run_status).toBe("failure");
    const outcome = JSON.parse(
      readFileSync(result.outputs.result_file!, "utf8"),
    );
    expect(outcome.status).toBe("failure");
    expect(outcome.error.code).toBe("BACKEND_ERROR");
    expect(result.summary).toContain("**Status:** ❌ Failure");
    expect(result.summary).toContain("`BACKEND_ERROR`");
  });

  test("cancels through the registrable bridge without exiting", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      behaviour: "cancel",
      cancel: "execute",
    });

    expect(result.completed).toBe(true);
    expect(result.aborted).toBe(true);
    expect(result.backendCalls).toEqual(["prepare", "execute"]);
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.outputs.run_status).toBe("cancelled");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("cancelled");
    const outcome = JSON.parse(
      readFileSync(result.outputs.result_file!, "utf8"),
    );
    expect(outcome.status).toBe("cancelled");
    expect(existsSync(result.outputs.events_file!)).toBe(true);
    expect(result.summary).toContain("**Status:** ⏹️ Cancelled");
  });

  test("a backend that reports success after cancellation is finalized as cancelled", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      // The fake backend reports success after the host cancelled, the way a
      // backend that ignores the lifecycle signal would.
      behaviour: "success",
      cancel: "execute",
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.aborted).toBe(true);
    expect(result.backendCalls).toEqual(["prepare", "execute"]);
    expect(result.outputs.run_status).toBe("cancelled");
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("cancelled");

    // The shared runner takes its own cancellation snapshot before execution
    // and finalizes the manifest as cancelled, so the published artifacts are
    // its word, not a success rewritten by the entry point.
    const runIds = readdirSync(result.runDir);
    expect(runIds).toHaveLength(1);
    const manifest = JSON.parse(
      readFileSync(join(result.runDir, runIds[0]!, "result.json"), "utf8"),
    ) as { status: string; conclusion: string };
    expect(manifest.status).toBe("cancelled");
    expect(manifest.conclusion).toBe("failure");
    expect(result.summary).toContain("**Status:** ⏹️ Cancelled");
  });

  test("cancel at registration acquires no token and makes no request", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      cancel: "registration",
    });

    expect(result.completed).toBe(true);
    expect(result.aborted).toBe(true);
    expect(result.backendCalls).toEqual([]);
    expect(result.outputs.run_status).toBe("cancelled");
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.outputs.github_token).toBeUndefined();
    expect(requests).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("cancelled");
    expect(existsSync(result.runDir)).toBe(false);
  });

  test("cancel during the GitHub checks never starts the backend", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      cancel: "timer",
      cancelDelayMs: 50,
      responseDelayMs: 300,
    });

    expect(result.aborted).toBe(true);
    expect(result.backendCalls).toEqual([]);
    expect(result.outputs.run_status).toBe("cancelled");
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.outputs.github_token).toBeUndefined();
    expect(existsSync(result.runDir)).toBe(false);
  });

  test("cancel during prepare never starts the backend", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      cancel: "timer",
      cancelDelayMs: 50,
      // Only prepare's own actor lookup is slow, so the cancellation lands
      // inside prepare and not in the earlier GitHub checks.
      responseDelayMs: 300,
      responseDelayPaths: ["/users/"],
    });

    expect(result.completed).toBe(true);
    expect(result.aborted).toBe(true);
    expect(result.backendCalls).toEqual([]);
    expect(result.outputs.run_status).toBe("cancelled");
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.outputs.github_token).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("cancelled");
    expect(existsSync(result.runDir)).toBe(false);
  });

  test("refuses an untrusted checkout before prepare", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      eventName: "pull_request",
      actor: "writer",
      otherPermission: "read",
      gitCheckout: true,
      payload: pullRequestPayload("outsider"),
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.backendCalls).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("UNSUPPORTED_POLICY");
    expect(result.errors[0]).toContain("write access");
    expect(result.outputs.run_status).toBeUndefined();
    expect(existsSync(result.runDir)).toBe(false);
    // Refused before prepare: the PR-authored config was never touched or
    // snapshotted, and no trusted config was restored as an authorization.
    expect(existsSync(join(result.workspace, ".claude", "settings.json"))).toBe(
      true,
    );
    expect(existsSync(join(result.workspace, ".claude-pr"))).toBe(false);
    expect(requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("refuses MCP configuration the contract cannot map", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      extraEnv: { CLAUDE_ARGS: "--mcp-config '{\"mcpServers\":{}}'" },
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.backendCalls).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("UNSUPPORTED_CAPABILITY");
    expect(result.errors[0]).toContain("MCP");
    expect(existsSync(result.runDir)).toBe(false);
  });

  test("fails before execution when the actor lacks write access", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      permission: "read",
    });

    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("write permissions");
    expect(result.backendCalls).toEqual([]);
    expect(existsSync(result.runDir)).toBe(false);
    expect(result.outputs.backend).toBeUndefined();
  });

  test("a cancellation inside the fork refusal is reported as cancelled", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      eventName: "issue_comment",
      payload: forkCommentPayload(),
      cancel: "timer",
      cancelDelayMs: 50,
      // Only the actor lookup inside the fork refusal is slow, so the
      // cancellation lands between its two awaits and before its early return.
      responseDelayMs: 300,
      responseDelayPaths: ["/users/"],
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.aborted).toBe(true);
    expect(result.backendCalls).toEqual([]);
    expect(result.outputs.run_status).toBe("cancelled");
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("cancelled");
    // It must not quietly end as a skipped fork.
    expect(result.stdout).not.toContain("allow_fork_prs");
    expect(existsSync(result.runDir)).toBe(false);
  });

  test("refuses an unknown agent_backend before the legacy path", async () => {
    const result = await runHarness({
      // A typo must not fall through to installing and running Claude.
      inputs: { agent_backend: "codx" },
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("INVALID_INPUT");
    expect(result.errors[0]).toContain("agent_backend");
    // No token, no REST call, no prepare, no install, no runner.
    expect(requests).toEqual([]);
    expect(result.backendCalls).toEqual([]);
    expect(existsSync(result.runDir)).toBe(false);
    expect(result.stdout).not.toContain("Auto-detected mode");
    expect(result.stdout).not.toContain("Preparing with mode");
    expect(result.stdout).not.toContain("Installing Claude Code");
    expect(result.stdout).not.toContain("Using custom Claude Code executable");
    expect(result.outputs.backend).toBeUndefined();
  });

  test.each([
    [
      "missing job token",
      true,
      { OVERRIDE_GITHUB_TOKEN: "old-token" },
      "Missing GitHub Actions job token",
    ],
    [
      "non-write-user bypass",
      false,
      { ALLOWED_NON_WRITE_USERS: "*" },
      "allowed_non_write_users is not supported",
    ],
  ] as const)(
    "rejects %s before REST or backend work",
    async (_, omitJobToken, extraEnv, message) => {
      const result = await runHarness({
        inputs: contractInputs(),
        agentConfig,
        omitJobToken,
        extraEnv,
      });

      expect(result.exitCode).toBe(1);
      expect(result.errors.join("\n")).toContain(message);
      expect(result.outputs.github_token).toBeUndefined();
      expect(requests).toEqual([]);
      expect(result.backendCalls).toEqual([]);
    },
  );

  test("skips a credential-free private fork before any token or request", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      eventName: "pull_request",
      actor: "outsider",
      payload: forkPullRequestPayload(true),
      omitJobToken: true,
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.stdout).toContain("allow_fork_prs");
    expect(result.backendCalls).toEqual([]);
    expect(requests).toEqual([]);
    expect(existsSync(result.runDir)).toBe(false);
  });

  test.each(["OPENAI_API_KEY", "CODEBUDDY_API_KEY"])(
    "a private fork with %s still reaches the actor authorization",
    async (name) => {
      const result = await runHarness({
        inputs: contractInputs(),
        agentConfig,
        eventName: "pull_request",
        actor: "outsider",
        payload: forkPullRequestPayload(true),
        permission: "read",
        // The value is a placeholder; nothing reads, compares or prints it.
        extraEnv: { [name]: "placeholder" },
      });

      expect(result.completed).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.errors).toHaveLength(1);
      // Refused by the actor authorization, not skipped as a credential-free fork.
      expect(result.errors[0]).toContain("write permissions");
      expect(result.errors[0]).not.toContain("allow_fork_prs");
      expect(
        requests.some((request) => request.path.includes("/collaborators/")),
      ).toBe(true);
      expect(result.backendCalls).toEqual([]);
      expect(existsSync(result.runDir)).toBe(false);
      expect(result.stdout).not.toContain("Preparing with mode");
      expect(result.stdout).not.toContain("Installing Claude Code");
    },
  );
});

/* --------------------------------------------------------------------------
 * Managed Issue task delivery
 *
 * The real entry point prepares the task, exports a committed snapshot,
 * calls an injected managed result, publishes the edit through the isolated
 * index, and updates the loopback tracking comment. The fake model writes a
 * real executable check in the task workspace; only the loopback GitHub
 * stand-in and the rewritten local Git origin are reachable.
 * ------------------------------------------------------------------------ */

describe("managed Issue task delivery", () => {
  const checkContents = [
    'const value = "managed-change";',
    'if (value !== "managed-change") throw new Error("check failed");',
    'console.log("managed check passed");',
    "",
  ].join("\n");

  test("publishes only the assigned task branch after a real managed check", async () => {
    const result = await runHarness({
      inputs: managedInputs(),
      eventName: "issue_comment",
      promptText: "",
      gitCheckout: true,
      withHost: false,
      managed: {
        edits: [{ path: "managed-check.ts", contents: checkContents }],
        check: { path: "managed-check.ts", expected: checkContents },
      },
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.backendCalls).toEqual([]);
    expect(result.managedCalls).toHaveLength(1);

    const call = result.managedCalls[0]!;
    expect(call.backend).toBe("codex");
    expect(call.profile).toBe("workspace-write");
    expect(call.prompt).toContain("Triggering comment:");
    expect(call.cwd).not.toBe(result.workspace);
    expect(call.cwd.startsWith(join(result.base, "managed-agent-"))).toBe(true);
    expect(
      call.tempRoot.startsWith(join(result.base, "managed-agent-result-")),
    ).toBe(true);
    expect(call.tempRoot).not.toBe(dirname(call.cwd));
    expect(call.wrote).toEqual(["managed-check.ts"]);
    expect(call.checked).toBe("managed-check.ts");

    const branch = result.outputs.branch_name!;
    expect(branch).toBeTruthy();
    expect(branch).not.toBe("main");
    expect(remoteBranches(result)).toEqual(["main", branch].sort());
    expect(remoteFile(result, "main", "README.md")).toBe("base");
    expect(remoteFile(result, branch, "managed-check.ts")).toBe(
      checkContents.trimEnd(),
    );
    expect(result.outputs.backend).toBe("codex");
    expect(result.outputs.run_status).toBe("success");
    expect(result.summary).toContain("Task branch published.");
    expect(result.summary).toContain("## Codex Report");

    const trackingComment = [...issueComments.values()].at(-1);
    expect(trackingComment?.body).toContain(branch);
    expect(unexpectedResponses).toBe(0);
    expect(Object.values(result.guardProbes).every(Boolean)).toBe(true);
  });

  test("publishes attached diagnostics when managed execution throws", async () => {
    const result = await runHarness({
      inputs: managedInputs(),
      eventName: "issue_comment",
      promptText: "",
      gitCheckout: true,
      withHost: false,
      managed: { throwManagedError: true },
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.outputs.diagnostic_dir).toContain(
      "agent-diagnostics-failure",
    );
    expect(result.summary).toContain("Phase: install");
    expect(result.summary).toContain(
      "managed install failed before an outcome",
    );
  });

  test("reports a successful no-change task without creating or pushing a branch", async () => {
    const result = await runHarness({
      inputs: managedInputs(),
      eventName: "issue_comment",
      promptText: "",
      gitCheckout: true,
      managed: { edits: [] },
    });

    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.managedCalls).toHaveLength(1);
    expect(result.outputs.run_status).toBe("success");
    expect(result.outputs.branch_name).toBeFalsy();
    expect(remoteBranches(result)).toEqual(["main"]);
    expect(result.summary).toContain("No changes to publish.");
    expect([...issueComments.values()].at(-1)?.body).toContain(
      "The task completed without changes to publish.",
    );
    expect(unexpectedResponses).toBe(0);
  });

  test("publishes nothing for a failed managed result", async () => {
    const result = await runHarness({
      inputs: managedInputs(),
      eventName: "issue_comment",
      promptText: "",
      gitCheckout: true,
      behaviour: "failure",
      managed: {
        edits: [
          { path: "must-not-exist.ts", contents: "throw new Error();\n" },
        ],
      },
    });

    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("failure");
    expect(result.managedCalls).toHaveLength(1);
    expect(result.managedCalls[0]?.wrote).toEqual([]);
    expect(result.outputs.run_status).toBe("failure");
    expect(result.outputs.conclusion).toBe("failure");
    expect(result.outputs.branch_name).toBeFalsy();
    expect(remoteBranches(result)).toEqual(["main"]);
    expect(result.summary).toContain("No task branch published.");
    expect([...issueComments.values()].at(-1)?.body).toContain(
      "Claude encountered an error",
    );
    expect(unexpectedResponses).toBe(0);
  });

  test("refuses a read-only actor before preparing or calling managed execution", async () => {
    const result = await runHarness({
      inputs: managedInputs(),
      eventName: "issue_comment",
      promptText: "",
      gitCheckout: true,
      permission: "read",
      managed: { edits: [] },
    });

    expect(result.exitCode).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("write permissions");
    expect(result.managedCalls).toEqual([]);
    expect(remoteBranches(result)).toEqual(["main"]);
    expect(unexpectedResponses).toBe(0);
  });

  test("refuses a fork comment before preparing or calling managed execution", async () => {
    const result = await runHarness({
      inputs: managedInputs(),
      eventName: "issue_comment",
      promptText: "",
      gitCheckout: true,
      payload: forkCommentPayload(),
      managed: { edits: [] },
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("allow_fork_prs");
    expect(result.managedCalls).toEqual([]);
    expect(remoteBranches(result)).toEqual(["main"]);
    expect(unexpectedResponses).toBe(0);
  });
});
/* --------------------------------------------------------------------------
 * Fork credential classification
 *
 * A private-repository fork event only skips early when the run holds no
 * credential that can act on the repository. Each supported authentication form
 * is listed explicitly, so a form missing from the implementation fails here.
 * ------------------------------------------------------------------------ */

describe("fork credential classification", () => {
  // One case per authentication form, not a copy of the implementation list:
  // the names come from `action.yml` and `validate-env.ts`. Values are
  // placeholders; nothing reads, compares or prints them.
  const authenticationForms: ReadonlyArray<
    readonly [string, Readonly<Record<string, string>>]
  > = [
    ["an Anthropic API key", { ANTHROPIC_API_KEY: "placeholder" }],
    ["a Claude OAuth token", { CLAUDE_CODE_OAUTH_TOKEN: "placeholder" }],
    ["a Codex API key", { CODEX_API_KEY: "placeholder" }],
    ["an OpenAI API key", { OPENAI_API_KEY: "placeholder" }],
    ["a CodeBuddy API key", { CODEBUDDY_API_KEY: "placeholder" }],
    ["a CodeBuddy auth token", { CODEBUDDY_AUTH_TOKEN: "placeholder" }],
    [
      "static AWS access keys",
      {
        AWS_ACCESS_KEY_ID: "placeholder",
        AWS_SECRET_ACCESS_KEY: "placeholder",
      },
    ],
    ["an AWS session token", { AWS_SESSION_TOKEN: "placeholder" }],
    ["a Bedrock bearer token", { AWS_BEARER_TOKEN_BEDROCK: "placeholder" }],
    [
      "Google application credentials",
      { GOOGLE_APPLICATION_CREDENTIALS: "placeholder" },
    ],
    ["a Microsoft Foundry key", { ANTHROPIC_FOUNDRY_API_KEY: "placeholder" }],
    [
      "a Microsoft Foundry resource",
      { ANTHROPIC_FOUNDRY_RESOURCE: "placeholder" },
    ],
    ["a job token", { DEFAULT_WORKFLOW_TOKEN: "placeholder" }],
    ["an OIDC request URL", { ACTIONS_ID_TOKEN_REQUEST_URL: "placeholder" }],
  ];

  test.each(authenticationForms)(
    "a private fork event with %s goes through the actor checks",
    (_form, env) => {
      expect(hasRepositoryCredentials(forkContext(true), env)).toBe(true);
    },
  );

  test("a private fork event without credentials is skipped", () => {
    expect(hasRepositoryCredentials(forkContext(true), {})).toBe(false);
  });

  test("a public fork event is classified by the environment only", () => {
    const context = forkContext(false);
    expect(hasRepositoryCredentials(context, {})).toBe(false);
    expect(
      hasRepositoryCredentials(context, { OPENAI_API_KEY: "placeholder" }),
    ).toBe(false);
    expect(
      hasRepositoryCredentials(context, {
        GITHUB_EVENT_NAME: "pull_request_target",
      }),
    ).toBe(true);
  });
});

/* --------------------------------------------------------------------------
 * Contract signal boundary
 *
 * The shared runner finalizes a cancelled manifest itself, so the entry point
 * publishes its word. The seam still needs a guard for a replacement runner
 * (`runAgent`) that ignores the signal and reports success after the host
 * cancelled: that success must be refused, not published.
 * ------------------------------------------------------------------------ */

describe("contract signal boundary", () => {
  function executionWith(
    runAgent: AgentContractExecution["runAgent"],
    signal: AbortSignal,
  ): { execution: AgentContractExecution; base: string } {
    const base = mkdtempSync(join(tmpdir(), "agent-contract-signal-"));
    tempDirs.push(base);
    const workspace = join(base, "workspace");
    mkdirSync(workspace);
    const configPath = join(base, "agent-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ schemaVersion: 1, policy: { profile: "read-only" } }),
    );
    const host = createTrustedHostContext(
      parseTrustedHostPolicy({
        target: "linux-remote",
        approvedWorkspaceRoots: [workspace],
        approvedTempRoots: [base],
        requiredControls: [],
        enforcedNativeDenyRules: {},
        protectedMcpServerIds: [],
        trustedConfigPaths: [],
        toolEnvGrants: [],
        verifiedExternalControls: [],
      }),
    );

    return {
      base,
      execution: {
        host,
        // Qualification rides on the injected runner only.
        isBackendQualified: () => true,
        runAgent,
        inputs: {
          INPUT_AGENT_BACKEND: "codex",
          INPUT_AGENT_CONFIG: configPath,
          prompt: "do the task",
        },
        promptText: "do the task",
        cwd: workspace,
        signal,
      },
    };
  }

  const successOutcome = {
    schemaVersion: 1 as const,
    runId: "run-1",
    backend: "codex" as const,
    status: "success" as const,
    conclusion: "success" as const,
    phase: "execute" as const,
    durationMs: 0,
    artifacts: {},
  };

  test("a runner that ignores the signal is refused after cancelling", async () => {
    const controller = new AbortController();
    const { execution } = executionWith(async () => {
      // The signal is ignored on purpose; only the seam's own check can see it.
      controller.abort();
      return successOutcome;
    }, controller.signal);

    await expect(executeAgentContract(execution)).rejects.toBeInstanceOf(
      AgentRunCancelledError,
    );
  });

  test("an uncancelled success outcome is returned as the runner reported it", async () => {
    const controller = new AbortController();
    const { execution } = executionWith(
      async () => successOutcome,
      controller.signal,
    );

    await expect(executeAgentContract(execution)).resolves.toEqual(
      successOutcome,
    );
  });
});

/* --------------------------------------------------------------------------
 * Isolation boundaries
 * ------------------------------------------------------------------------ */

describe("isolation boundaries", () => {
  test("refuses every outbound request outside the loopback stand-in", async () => {
    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      withHost: false,
    });

    expect(result.completed).toBe(true);
    // The child installs the guard before it imports the entry point: `fetch`,
    // `node:http` and `node:https` all refuse a different origin, including a
    // different port on the same loopback address.
    expect(result.guardProbes).toEqual({
      fetch: true,
      http: true,
      https: true,
    });
    expect(unexpectedResponses).toBe(0);
    expect(
      requests.every(
        (request) =>
          request.path.startsWith("/users/") ||
          request.path.includes("/collaborators/"),
      ),
    ).toBe(true);
  });

  test("a checkout-free scenario cannot reach this repository's config", async () => {
    // Regression for the observed mutation: with TEMP/TMP/TMPDIR pointing
    // inside this repository (`node_modules/verify-final-*/iso/tmp`), the
    // scenario temp root was created under `node_modules`, and the workspace
    // had no `.git` of its own. The contract path still configures git
    // unconditionally (`git config user.name`, `git remote set-url origin`)
    // and intentionally continues when git fails, so git walked up, found this
    // repository's `.git` and wrote it: `origin` became the loopback bot URL
    // and a bot identity was added, silently.
    //
    // Containment is a harness property, not a production change: the worker
    // and the helper get `GIT_CEILING_DIRECTORIES` = the scenario temp root
    // (the workspace's parent). This scenario restores the dangerous layout by
    // putting its temp root under `node_modules` and asserts this repository's
    // config is byte-identical afterwards.
    const repositoryConfig = join(repositoryRoot, ".git", "config");
    const before = digestFile(repositoryConfig);
    const isolationRoot = mkdtempSync(
      join(repositoryRoot, "node_modules", "agent-entrypoint-isolation-"),
    );
    // Cleaned up with the other scenario roots, even when an assertion fails.
    tempDirs.push(isolationRoot);

    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      tempParent: isolationRoot,
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(0);
    // The success path really ran the git configuration attempt.
    expect(result.backendCalls).toEqual(["prepare", "execute"]);
    expect(result.workspace.startsWith(isolationRoot)).toBe(true);
    expect(digestFile(repositoryConfig)).toBe(before);
  });

  test("a checkout-free scenario cannot reach a nested parent repository's config", async () => {
    // Fail-closed negative control. A disposable parent repository is created
    // in a temp directory and the scenario root is nested inside it. Without
    // the ceiling the same production writes would land in the parent's
    // `.git/config` (origin and user identity); proving it stays untouched
    // means a lost ceiling fails here, against a throwaway repository, and can
    // never reach this repository's config again.
    const parentRoot = mkdtempSync(
      join(tmpdir(), "agent-entrypoint-parent-repo-"),
    );
    tempDirs.push(parentRoot);
    const parentHome = join(parentRoot, "home");
    mkdirSync(parentHome);
    writeGlobalConfig(parentHome, null);
    // The helper's own ceiling is the repository it is creating; the current
    // working directory is still discovered as a repository.
    git(["init", "-b", "main"], parentRoot, parentHome, parentRoot);
    const sentinelOrigin = "https://sentinel.invalid/nested/parent.git";
    git(
      ["remote", "add", "origin", sentinelOrigin],
      parentRoot,
      parentHome,
      parentRoot,
    );
    const parentConfig = join(parentRoot, ".git", "config");
    const before = digestFile(parentConfig);

    const result = await runHarness({
      inputs: contractInputs(),
      agentConfig,
      tempParent: parentRoot,
    });

    expect(result.completed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.workspace.startsWith(parentRoot)).toBe(true);
    expect(digestFile(parentConfig)).toBe(before);
    // The sentinel origin survives; the loopback bot URL never replaced it.
    expect(readFileSync(parentConfig, "utf8")).toContain(sentinelOrigin);
  });

  // Last, so it covers every scenario above. It reports names and states only,
  // never the contents of a git configuration file.
  test("leaves this repository and the user git configuration untouched", () => {
    expect(changedProtectedFiles()).toEqual([]);
  });
});
