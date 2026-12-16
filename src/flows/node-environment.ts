import { randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";

import {
  WorkflowContextMaterializer,
  type NodeContextViewPlan,
  type NodeContextMount,
  type ResolvedWorkflowOutput,
  type WorkflowRunSnapshot,
} from "./context-materializer";
import type { WorkflowAgentNodePlan, WorkflowPlan } from "./workflow-plan";
import type { WorkflowErrorCode, WorkflowTool } from "./workflow-schema";

export const NODE_ENVIRONMENT_MARKER = ".node-environment-owner" as const;
export type NodeBackend = "codex" | "claude" | "codebuddy" | "fake";
export type NodeSandboxMode = "read-only" | "workspace-write";

export interface InstalledNodeSkill {
  readonly id: string;
  readonly agentName: string;
  readonly installedName: string;
  readonly sourcePath: string;
  readonly relativePath: string;
}

export interface NodeEnvironmentFsHooks {
  lstat(path: string): Promise<Awaited<ReturnType<typeof lstat>>>;
  realpath(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  mkdir(
    path: string,
    options: { recursive?: boolean; mode?: number },
  ): Promise<unknown>;
  readFile(path: string): Promise<Buffer>;
  writeFile(
    path: string,
    contents: string | Buffer,
    options: { flag?: string; mode?: number },
  ): Promise<unknown>;
  rm(
    path: string,
    options: { recursive?: boolean; force?: boolean },
  ): Promise<void>;
}

export interface NodeEnvironmentActivation {
  readonly evaluated: boolean;
  readonly result: boolean | null;
}

export interface PrepareNodeEnvironmentOptions {
  readonly plan: WorkflowPlan;
  readonly nodeId: string;
  readonly attempt: number;
  readonly backend: NodeBackend;
  readonly activation: NodeEnvironmentActivation;
  readonly runRoot: string;
  readonly runtimeRoot: string;
  readonly context: NodeContextViewPlan;
  readonly prepareWorktree?: (path: string) => Promise<void>;
  readonly skillSourceRoot: string;
  readonly safeEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly credentials?: Readonly<Record<string, string | undefined>>;
  readonly hooks?: NodeEnvironmentFsHooks;
  readonly skillSuffix?: () => string;
  readonly ownershipId?: () => string;
}

export interface CompileNodeExecutionContextOptions
  extends Omit<PrepareNodeEnvironmentOptions, "context"> {
  readonly contextMaterializer: WorkflowContextMaterializer;
  readonly snapshot: WorkflowRunSnapshot;
  readonly resolvedOutputs: readonly ResolvedWorkflowOutput[];
}

export interface NodeExecutionContextPlan {
  readonly status: "ready";
  readonly nodeId: string;
  readonly backend: NodeBackend;
  readonly attempt: number;
  readonly stageRoot: string;
  readonly runtimeRoot: string;
  readonly homeRoot: string;
  readonly tempRoot: string;
  readonly ipcDirectory: string;
  readonly worktreeRoot: string;
  readonly diagnosticsDirectory: string;
  readonly resultSocket: string;
  readonly cwd: string;
  readonly sandbox: NodeSandboxMode;
  readonly tools: readonly WorkflowTool[];
  readonly skills: readonly InstalledNodeSkill[];
  readonly context: NodeContextViewPlan;
  readonly mounts: readonly NodeContextMount[];
  readonly envAllowlist: Readonly<Record<string, string>>;
  readonly ownershipId: string;
  cleanup(): Promise<void>;
}

export interface SkippedNodeExecutionContext {
  readonly status: "skipped";
  readonly nodeId: string;
}

export type PreparedNodeEnvironment =
  | NodeExecutionContextPlan
  | SkippedNodeExecutionContext;

export class WorkflowEnvironmentError extends Error {
  readonly code: WorkflowErrorCode;

  constructor(code: WorkflowErrorCode, message: string) {
    super(message);
    this.name = "WorkflowEnvironmentError";
    this.code = code;
  }
}

const DEFAULT_HOOKS: NodeEnvironmentFsHooks = Object.freeze({
  lstat,
  realpath,
  readdir,
  mkdir,
  readFile,
  writeFile,
  rm,
});

const SAFE_ENV_NAMES = new Set(["CI", "NO_COLOR", "LANG", "LC_ALL"]);

const BACKEND_ENV_NAMES: Readonly<Record<NodeBackend, readonly string[]>> =
  Object.freeze({
    codex: Object.freeze(["CODEX_HOME", "CODEX_GATEWAY_TOKEN"]),
    claude: Object.freeze([
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
    ]),
    codebuddy: Object.freeze([
      "CODEBUDDY_CONFIG_DIR",
      "CODEBUDDY_API_KEY",
      "CODEBUDDY_INTERNET_ENVIRONMENT",
    ]),
    fake: Object.freeze(["FAKE_HOME"]),
  });

function fail(code: WorkflowErrorCode, message: string): never {
  throw new WorkflowEnvironmentError(code, message);
}

function safeValue(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function validSuffix(value: string): boolean {
  return /^[a-z0-9]{4,16}$/.test(value);
}

async function assertRealDirectory(
  path: string,
  hooks: NodeEnvironmentFsHooks,
): Promise<string> {
  if (!isAbsolute(path) || path.includes("\0"))
    fail("WF_ENVIRONMENT_INVALID", "Environment path must be absolute");
  const expected = resolve(path);
  try {
    const info = await hooks.lstat(expected);
    if (info.isSymbolicLink() || !info.isDirectory())
      fail(
        "WF_ENVIRONMENT_INVALID",
        "Environment path must be a real directory",
      );
    const canonical = resolve(await hooks.realpath(expected));
    if (!samePath(canonical, expected))
      fail(
        "WF_ENVIRONMENT_INVALID",
        "Environment path must not traverse a symlink",
      );
    return canonical;
  } catch (error) {
    if (error instanceof WorkflowEnvironmentError) throw error;
    fail("WF_ENVIRONMENT_INVALID", "Environment directory is unavailable");
  }
}

async function ensureOwnedSegments(
  root: string,
  segments: readonly string[],
  hooks: NodeEnvironmentFsHooks,
): Promise<string> {
  let current = root;
  for (const segment of segments) {
    if (
      !/^[a-zA-Z0-9._-]+$/.test(segment) ||
      segment === "." ||
      segment === ".."
    ) {
      fail("WF_ENVIRONMENT_INVALID", "Environment path segment is invalid");
    }
    current = join(current, segment);
    try {
      await hooks.mkdir(current, { recursive: false, mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        fail(
          "WF_ENVIRONMENT_INVALID",
          "Environment directory could not be created",
        );
      }
    }
    await assertRealDirectory(current, hooks);
  }
  return current;
}

function agentNode(plan: WorkflowPlan, nodeId: string): WorkflowAgentNodePlan {
  const node = plan.nodes.find(({ id }) => id === nodeId);
  if (node === undefined || node.type !== "agent")
    fail("WF_ENVIRONMENT_INVALID", `Node ${nodeId} is not an agent node`);
  return node;
}

function environmentAllowlist(
  backend: NodeBackend,
  homeRoot: string,
  tempRoot: string,
  runtimeRoot: string,
  cwd: string,
  safeEnvironment: Readonly<Record<string, string | undefined>>,
  credentials: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const allowedBackend = new Set(BACKEND_ENV_NAMES[backend]);
  const env: Record<string, string> = Object.create(null);
  env.HOME = homeRoot;
  env.TMPDIR = tempRoot;
  env.TMP = tempRoot;
  env.TEMP = tempRoot;
  env.PWD = cwd;
  env.PATH = [
    join(runtimeRoot, "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].join(":");
  if (backend === "codex") env.CODEX_HOME = homeRoot;
  else if (backend === "claude") env.CLAUDE_CONFIG_DIR = homeRoot;
  else if (backend === "codebuddy") env.CODEBUDDY_CONFIG_DIR = homeRoot;
  else env.FAKE_HOME = homeRoot;
  for (const [name, value] of Object.entries(safeEnvironment)) {
    if (!SAFE_ENV_NAMES.has(name) || value === undefined) continue;
    if (!safeValue(value))
      fail("WF_ENVIRONMENT_INVALID", "Safe environment value is invalid");
    env[name] = value;
  }
  for (const [name, value] of Object.entries(credentials)) {
    if (!allowedBackend.has(name) || value === undefined) continue;
    if (!safeValue(value) || value.length === 0)
      fail("WF_ENVIRONMENT_INVALID", "Backend credential value is invalid");
    env[name] = value;
  }
  return Object.freeze(env);
}

interface ValidatedSkillFile {
  readonly relativePath: string;
  readonly sourcePath: string;
}

interface ValidatedSkillTree {
  readonly directoryPath: string;
  readonly directories: readonly string[];
  readonly files: readonly ValidatedSkillFile[];
}

async function assertRealSkillEntry(
  path: string,
  kind: "directory" | "file",
  skillId: string,
  hooks: NodeEnvironmentFsHooks,
): Promise<string> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await hooks.lstat(path);
  } catch {
    fail("WF_ENVIRONMENT_INVALID", `Skill ${skillId} is unavailable`);
  }
  if (
    info.isSymbolicLink() ||
    (kind === "directory" ? !info.isDirectory() : !info.isFile())
  )
    fail(
      "WF_ENVIRONMENT_INVALID",
      `Skill ${skillId} must contain only real ${kind === "directory" ? "directories" : "files"}`,
    );
  let canonical: string;
  try {
    canonical = resolve(await hooks.realpath(path));
  } catch {
    fail("WF_ENVIRONMENT_INVALID", `Skill ${skillId} is unavailable`);
  }
  if (!samePath(canonical, resolve(path)))
    fail(
      "WF_ENVIRONMENT_INVALID",
      `Skill ${skillId} must not traverse a symlink or junction`,
    );
  return canonical;
}

async function validateSkillSourcePath(
  root: string,
  skill: WorkflowAgentNodePlan["agent"]["skills"][number],
  hooks: NodeEnvironmentFsHooks,
): Promise<{ readonly sourcePath: string; readonly directoryPath: string }> {
  if (
    isAbsolute(skill.path) ||
    skill.path.includes("\\") ||
    skill.path.includes("\0")
  )
    fail("WF_ENVIRONMENT_INVALID", `Skill ${skill.id} escapes its source root`);
  const segments = skill.path.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  )
    fail("WF_ENVIRONMENT_INVALID", `Skill ${skill.id} escapes its source root`);
  const sourceCandidate = resolve(root, ...segments);
  if (!isWithin(root, sourceCandidate))
    fail("WF_ENVIRONMENT_INVALID", `Skill ${skill.id} escapes its source root`);

  let current = root;
  let sourcePath = "";
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]!);
    const kind = index === segments.length - 1 ? "file" : "directory";
    const canonical = await assertRealSkillEntry(
      current,
      kind,
      skill.id,
      hooks,
    );
    if (!isWithin(root, canonical))
      fail(
        "WF_ENVIRONMENT_INVALID",
        `Skill ${skill.id} escapes its source root`,
      );
    if (kind === "file") sourcePath = canonical;
  }
  return Object.freeze({
    sourcePath,
    directoryPath: resolve(dirname(sourcePath)),
  });
}

async function validateSkillResourceTree(
  directoryPath: string,
  skillId: string,
  hooks: NodeEnvironmentFsHooks,
): Promise<ValidatedSkillTree> {
  const directories: string[] = [];
  const files: ValidatedSkillFile[] = [];

  const walk = async (
    currentDirectory: string,
    relativeDirectory: string,
  ): Promise<void> => {
    let names: string[];
    try {
      names = await hooks.readdir(currentDirectory);
    } catch {
      fail("WF_ENVIRONMENT_INVALID", `Skill ${skillId} is unavailable`);
    }
    for (const name of names.slice().sort()) {
      if (
        name.length === 0 ||
        name === "." ||
        name === ".." ||
        name.includes("/") ||
        name.includes("\\") ||
        name.includes("\0")
      )
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Skill ${skillId} contains an invalid resource path`,
        );
      const sourcePath = join(currentDirectory, name);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await hooks.lstat(sourcePath);
      } catch {
        fail("WF_ENVIRONMENT_INVALID", `Skill ${skillId} is unavailable`);
      }
      if (info.isSymbolicLink())
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Skill ${skillId} must not contain symlinks or junctions`,
        );

      const canonical = await assertRealSkillEntry(
        sourcePath,
        info.isDirectory() ? "directory" : "file",
        skillId,
        hooks,
      );
      if (!isWithin(directoryPath, canonical))
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Skill ${skillId} resource escapes its source directory`,
        );
      const relativePath =
        relativeDirectory.length === 0
          ? name
          : posix.join(relativeDirectory, name);
      if (info.isDirectory()) {
        directories.push(relativePath);
        await walk(sourcePath, relativePath);
      } else if (info.isFile()) {
        files.push(Object.freeze({ relativePath, sourcePath }));
      } else {
        fail(
          "WF_ENVIRONMENT_INVALID",
          `Skill ${skillId} must contain only regular files and directories`,
        );
      }
    }
  };

  await walk(directoryPath, "");
  return Object.freeze({
    directoryPath,
    directories: Object.freeze(directories),
    files: Object.freeze(files),
  });
}

async function copyValidatedSkillTree(
  tree: ValidatedSkillTree,
  destinationRoot: string,
  skillId: string,
  hooks: NodeEnvironmentFsHooks,
): Promise<void> {
  await hooks.mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  for (const directory of tree.directories) {
    await hooks.mkdir(join(destinationRoot, ...directory.split("/")), {
      recursive: false,
      mode: 0o700,
    });
  }
  for (const file of tree.files) {
    await assertRealSkillEntry(file.sourcePath, "file", skillId, hooks);
    const content = await hooks.readFile(file.sourcePath);
    await assertRealSkillEntry(file.sourcePath, "file", skillId, hooks);
    await hooks.writeFile(
      join(destinationRoot, ...file.relativePath.split("/")),
      content,
      { flag: "wx", mode: 0o400 },
    );
  }
}

async function installNodeSkills(
  node: WorkflowAgentNodePlan,
  skillSourceRoot: string,
  homeRoot: string,
  suffixFactory: () => string,
  hooks: NodeEnvironmentFsHooks,
): Promise<readonly InstalledNodeSkill[]> {
  if (node.agent.skills.length === 0) return Object.freeze([]);
  const root = await assertRealDirectory(skillSourceRoot, hooks);
  const installed: InstalledNodeSkill[] = [];
  const suffix = suffixFactory();
  if (!validSuffix(suffix))
    fail("WF_ENVIRONMENT_INVALID", "Skill suffix is invalid");
  for (const skill of node.agent.skills) {
    const source = await validateSkillSourcePath(root, skill, hooks);
    const tree = await validateSkillResourceTree(
      source.directoryPath,
      skill.id,
      hooks,
    );
    const installedName = `${node.agent.agentName}-${skill.id}-${suffix}`;
    const installedRoot = join(homeRoot, ".agents", "skills", installedName);
    await copyValidatedSkillTree(tree, installedRoot, skill.id, hooks);
    installed.push(
      Object.freeze({
        id: skill.id,
        agentName: node.agent.agentName,
        installedName,
        sourcePath: source.sourcePath,
        relativePath: posix.join(
          ".agents",
          "skills",
          installedName,
          "SKILL.md",
        ),
      }),
    );
  }
  return Object.freeze(installed);
}

export async function compileNodeExecutionContextPlan(
  options: CompileNodeExecutionContextOptions,
): Promise<PreparedNodeEnvironment> {
  if (!options.activation.evaluated || options.activation.result !== true) {
    return Object.freeze({
      status: "skipped" as const,
      nodeId: options.nodeId,
    });
  }
  await options.contextMaterializer.materialize(
    options.plan,
    options.snapshot,
    options.resolvedOutputs,
  );
  const context = options.contextMaterializer.getNodeContextView(
    options.plan,
    options.nodeId,
  );
  return await prepareNodeEnvironment({ ...options, context });
}
export async function prepareNodeEnvironment(
  options: PrepareNodeEnvironmentOptions,
): Promise<PreparedNodeEnvironment> {
  if (!Number.isSafeInteger(options.attempt) || options.attempt <= 0) {
    fail("WF_ENVIRONMENT_INVALID", "Attempt index must be positive");
  }
  if (!options.activation.evaluated || options.activation.result !== true) {
    return Object.freeze({
      status: "skipped" as const,
      nodeId: options.nodeId,
    });
  }
  const node = agentNode(options.plan, options.nodeId);
  const writable = node.agent.sandbox === "workspace-write";
  if (
    writable !== (options.prepareWorktree !== undefined) ||
    writable !== node.agent.context.scopes.includes("worktree")
  )
    fail(
      "WF_UNSUPPORTED_SCOPE",
      "The worktree scope requires Host workspace preparation.",
    );
  if (options.context.mounts.some(({ readOnly }) => !readOnly))
    fail("WF_MOUNT_CONFLICT", "Agent context mounts must be read-only");

  const hooks = options.hooks ?? DEFAULT_HOOKS;
  const runRoot = await assertRealDirectory(options.runRoot, hooks);
  const runtimeRoot = await assertRealDirectory(options.runtimeRoot, hooks);
  const stagesRoot = await ensureOwnedSegments(
    runRoot,
    ["stages", options.nodeId],
    hooks,
  );
  const stageRoot = join(stagesRoot, `attempt-${options.attempt}`);
  try {
    await hooks.mkdir(stageRoot, { recursive: false, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      fail("WF_MOUNT_CONFLICT", "Attempt environment already exists");
    fail("WF_ENVIRONMENT_INVALID", "Attempt environment could not be created");
  }

  const homeRoot = join(stageRoot, "home");
  const tempRoot = join(stageRoot, "temp");
  const ipcDirectory = join(stageRoot, "ipc");
  const worktreeRoot = join(stageRoot, "worktree");
  const diagnosticsDirectory = join(stageRoot, "diagnostics");
  const ownershipId = (options.ownershipId ?? (() => randomUUID()))();
  if (
    typeof ownershipId !== "string" ||
    !/^[A-Za-z0-9._-]{4,128}$/.test(ownershipId)
  ) {
    await hooks.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
    fail("WF_ENVIRONMENT_INVALID", "Environment ownership id is invalid");
  }
  try {
    await Promise.all([
      hooks.mkdir(homeRoot, { mode: 0o700 }),
      hooks.mkdir(tempRoot, { mode: 0o700 }),
      hooks.mkdir(ipcDirectory, { mode: 0o700 }),
      hooks.mkdir(worktreeRoot, { mode: 0o700 }),
      hooks.mkdir(diagnosticsDirectory, { mode: 0o700 }),
    ]);
    await options.prepareWorktree?.(worktreeRoot);
    const skills = await installNodeSkills(
      node,
      options.skillSourceRoot,
      homeRoot,
      options.skillSuffix ?? (() => randomBytes(4).toString("hex")),
      hooks,
    );
    const directoryTarget = writable
      ? "/agent/workspace"
      : (options.context.mounts.find(
          ({ kind, scope }) => kind === "directory" && scope === "head",
        )?.target ??
        options.context.mounts.find(({ kind }) => kind === "directory")
          ?.target);
    if (directoryTarget === undefined)
      fail(
        "WF_ENVIRONMENT_INVALID",
        "Agent environment requires a directory mount",
      );
    const envAllowlist = environmentAllowlist(
      options.backend,
      homeRoot,
      tempRoot,
      runtimeRoot,
      directoryTarget,
      options.safeEnvironment ?? {},
      options.credentials ?? {},
    );
    await hooks.writeFile(
      join(stageRoot, NODE_ENVIRONMENT_MARKER),
      JSON.stringify({
        ownershipId,
        nodeId: options.nodeId,
        attempt: options.attempt,
      }),
      { flag: "wx", mode: 0o400 },
    );
    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      const markerPath = join(stageRoot, NODE_ENVIRONMENT_MARKER);
      let marker: unknown;
      try {
        marker = JSON.parse(
          (await hooks.readFile(markerPath)).toString("utf8"),
        ) as unknown;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          cleaned = true;
          return;
        }
        fail(
          "WF_ENVIRONMENT_INVALID",
          "Attempt environment ownership could not be verified",
        );
      }
      if (
        typeof marker !== "object" ||
        marker === null ||
        (marker as { ownershipId?: unknown }).ownershipId !== ownershipId
      ) {
        fail(
          "WF_ENVIRONMENT_INVALID",
          "Attempt environment ownership does not match",
        );
      }
      await hooks.rm(stageRoot, { recursive: true, force: true });
      cleaned = true;
    };
    return Object.freeze({
      status: "ready" as const,
      nodeId: options.nodeId,
      backend: options.backend,
      attempt: options.attempt,
      stageRoot,
      runtimeRoot,
      homeRoot,
      tempRoot,
      ipcDirectory,
      worktreeRoot,
      diagnosticsDirectory,
      resultSocket: join(ipcDirectory, "result.sock"),
      cwd: directoryTarget,
      sandbox: node.agent.sandbox,
      tools: Object.freeze([...node.agent.tools]),
      skills,
      context: options.context,
      mounts: options.context.mounts,
      envAllowlist,
      ownershipId,
      cleanup,
    });
  } catch (error) {
    await hooks.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
