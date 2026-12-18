import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { actionRepository, flows, templatePath } from "./agent-caller-paths";
import { github } from "./agent-rollout-github";
import {
  fullSha,
  parseContract,
  planRepository,
  policyPath,
  selectFlows,
  type Change,
} from "./agent-rollout-plan";
import { selectInBrowser } from "./interactive-agent-rollout";

const root = join(import.meta.dir, "..");
const accountPattern = /^[a-z\d][a-z\d-]{0,38}$/i;

export function normalizeRepositories(list: string, org?: string): string[] {
  const byName = new Map<string, string>();
  for (const entry of list.split(",")) {
    const name = entry.trim();
    const fullName = org && !name.includes("/") ? org + "/" + name : name;
    const [owner, repo, extra] = fullName.split("/");
    if (
      !owner ||
      !accountPattern.test(owner) ||
      !repo ||
      !/^[a-z\d._-]+$/i.test(repo) ||
      repo === "." ||
      repo === ".." ||
      extra !== undefined ||
      (org && owner.toLowerCase() !== org.toLowerCase())
    ) {
      throw new Error(
        "Invalid repository selection: " +
          name +
          ". Use owner/repository or --org with repository names.",
      );
    }
    byName.set(fullName.toLowerCase(), fullName);
  }
  return [...byName.values()];
}

function currentRepository(): string {
  const result = Bun.spawnSync([
    "gh",
    "repo",
    "view",
    "--json",
    "nameWithOwner",
    "--jq",
    ".nameWithOwner",
  ]);
  if (!result.success)
    throw new Error(
      "Cannot resolve the current repository. Use --repo owner/repository.",
    );
  return result.stdout.toString().trim();
}

function printDiff(change: Change): void {
  const directory = mkdtempSync(join(tmpdir(), "agent-rollout-"));
  try {
    writeFileSync(join(directory, "before"), change.before ?? "");
    writeFileSync(join(directory, "after"), change.after);
    const result = Bun.spawnSync(
      [
        "git",
        "diff",
        "--no-index",
        "--no-color",
        "--no-ext-diff",
        "--",
        "before",
        "after",
      ],
      { cwd: directory },
    );
    if (result.exitCode !== 1 || !result.stdout.byteLength)
      throw new Error(
        "Could not generate a diff for " +
          change.path +
          ": " +
          result.stderr.toString(),
      );
    console.log(
      result.stdout
        .toString()
        .replace(
          /^diff --git a\/before b\/after\n/m,
          "diff --git a/" + change.path + " b/" + change.path + "\n",
        )
        .replace(
          /^--- a\/before$/m,
          "--- " +
            (change.before === undefined ? "/dev/null" : "a/" + change.path),
        )
        .replace(/^\+\+\+ b\/after$/m, "+++ b/" + change.path)
        .trimEnd(),
    );
  } finally {
    rmSync(join(directory, "before"), { force: true });
    rmSync(join(directory, "after"), { force: true });
    rmdirSync(directory);
  }
}

function help(mode: "provision" | "sync") {
  console.log(
    [
      "bun run agents:" + mode,
      "  -R, --repo <owner/repo>  One repository (defaults to the current gh repository).",
      "      --org <owner>       Select repositories in an organization you own.",
      "      --repos <list>      Comma-separated names with --org, or owner/repo entries without --org.",
      "  -i, --interactive       Choose repositories and flows in a local browser.",
      "      --no-open           Print the interactive URL without opening it automatically.",
      "      --flows <list>      Comma-separated flow IDs (default: comment,pr-review,implement,implement-pr).",
      "      --sha <full-sha>    Reviewed commit (default: live codex head in " +
        actionRepository +
        ").",
      "      --dry-run           Print the proposed changes (default).",
      "      --create-pr         Create one branch and draft PR per repository with changes.",
      "  -h, --help              Show this help.",
      "",
      "Use authenticated gh credentials with Contents, Workflows and Pull requests write access for PR creation.",
    ].join("\n"),
  );
}

async function main(args: string[]) {
  const [mode, ...flags] = args;
  if (mode !== "provision" && mode !== "sync")
    throw new Error("Choose provision or sync.");
  const { values } = parseArgs({
    args: flags,
    options: {
      repo: { type: "string", short: "R" },
      org: { type: "string" },
      repos: { type: "string" },
      interactive: { type: "boolean", short: "i" },
      "no-open": { type: "boolean" },
      flows: { type: "string" },
      sha: { type: "string" },
      "dry-run": { type: "boolean" },
      "create-pr": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return help(mode);
  if (values["dry-run"] && values["create-pr"])
    throw new Error("--dry-run and --create-pr are mutually exclusive.");
  if (
    values.repo !== undefined &&
    (values.org !== undefined || values.repos !== undefined)
  ) {
    throw new Error("--repo is mutually exclusive with --org and --repos.");
  }
  if (values.org !== undefined && !accountPattern.test(values.org))
    throw new Error("Invalid --org.");
  if (values["no-open"] && !values.interactive)
    throw new Error("--no-open requires --interactive.");
  const write = values["create-pr"] === true;
  const selected = selectFlows(values.flows);
  const explicitSha =
    values.sha === undefined ? undefined : fullSha(values.sha);
  const explicit = values.repo ?? values.repos;
  const named =
    explicit === undefined
      ? undefined
      : normalizeRepositories(explicit, values.org);
  if (
    values.repo !== undefined &&
    (named?.length !== 1 || values.repo.includes(","))
  )
    throw new Error("--repo selects one repository. Use --repos for a list.");
  if (values.org && !named && !values.interactive)
    throw new Error("--org requires --repos or --interactive.");
  const gh = github();
  const sha = explicitSha ?? gh.defaultSha();
  const repositories =
    named ??
    (values.interactive
      ? gh.listRepositories(values.org ?? gh.viewer, values.org !== undefined)
      : normalizeRepositories(currentRepository()));
  if (!repositories.length) throw new Error("No eligible repositories found.");
  const selection = values.interactive
    ? await selectInBrowser(
        { repositories, flows: selected, write, mode },
        !values["no-open"],
      )
    : { repositories, flows: selected };
  if (!selection) return;
  const contracts = new Map(
    flows.map((flow) => [flow, parseContract(gh.readShared(sha, flow), flow)]),
  );
  const readLocal = async (path: string) =>
    (await Bun.file(join(root, path)).text()).replaceAll("\r\n", "\n");
  const templates =
    mode === "provision"
      ? new Map(
          await Promise.all(
            selection.flows.map(
              async (flow) =>
                [flow, await readLocal(templatePath(flow))] as const,
            ),
          ),
        )
      : new Map();
  const marker =
    mode === "provision"
      ? await readLocal("examples/ci-opening-marker.yml")
      : "";
  const policy = mode === "provision" ? await readLocal(policyPath) : "";
  console.log(
    (write ? "Draft PR plan" : "Dry run") + " · " + mode + " · " + sha,
  );
  for (const name of selection.repositories) {
    try {
      const target = gh.readTarget(name, write);
      const { changes, notices } = planRepository({
        mode,
        sha,
        selected: selection.flows,
        contracts,
        marker,
        policy,
        readFile: target.readFile,
        readPrevious: gh.readShared,
        readTemplate: (flow) => templates.get(flow)!,
      });
      console.log(
        "\n" +
          name +
          " (" +
          target.repo.default_branch +
          " at " +
          target.head +
          ")",
      );
      for (const notice of notices) console.log(notice);
      if (!changes.length) {
        console.log("No changes.");
        continue;
      }
      for (const change of changes) printDiff(change);
      if (write) {
        const title =
          mode === "provision"
            ? "Provision managed Agent workflow callers"
            : "Sync managed Agent workflow pins";
        console.log(gh.createDraft(target, changes, title));
      }
    } catch (error) {
      console.error(
        name + ": " + (error instanceof Error ? error.message : String(error)),
      );
      process.exitCode = 1;
    }
  }
  if (mode === "provision")
    console.log(
      "\nRun bun run vars:configure for backend, model, timeout, diagnostics and write policy settings.",
    );
}

if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
