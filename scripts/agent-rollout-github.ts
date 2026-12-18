import { randomUUID } from "node:crypto";
import { actionRepository, sharedPath, type Flow } from "./agent-caller-paths";
import { fullSha, type Change } from "./agent-rollout-plan";

type GhResult = { ok: boolean; output: string; error: string };
function gh(args: string[], input?: unknown): GhResult {
  const child = Bun.spawnSync(["gh", ...args], {
    stdin: input === undefined ? "ignore" : Buffer.from(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: child.success,
    output: child.stdout.toString(),
    error: child.stderr.toString().trim(),
  };
}

function checked(result: GhResult, operation: string): string {
  if (!result.ok)
    throw new Error(operation + ": " + (result.error || "gh failed"));
  return result.output.trim();
}

interface Repository {
  full_name: string;
  owner: { login: string; type: string };
  default_branch: string;
  visibility: string;
  archived: boolean;
  disabled: boolean;
  permissions?: { push?: boolean; admin?: boolean };
}

export function validateRepository(
  repo: Repository,
  viewer: string,
  ownsOrganization: (org: string) => boolean,
) {
  const owner = repo.owner.login;
  const owned =
    repo.owner.type === "User"
      ? owner.toLowerCase() === viewer.toLowerCase()
      : repo.owner.type === "Organization" && ownsOrganization(owner);
  if (!owned)
    throw new Error(
      "Select a personal repository you own or an organization where you are an owner.",
    );
  if (repo.archived || repo.disabled || !repo.default_branch) {
    throw new Error(
      "The repository needs an active default branch for the draft PR.",
    );
  }
}

const encode = encodeURIComponent;

export function github(runGh = gh) {
  function api<T>(path: string, data?: unknown): T {
    const args = ["api", "--hostname", "github.com", path];
    if (data !== undefined) args.push("--method", "POST", "--input", "-");
    return JSON.parse(checked(runGh(args, data), path)) as T;
  }

  const auth = checked(
    runGh(["api", "--hostname", "github.com", "--include", "user"]),
    "Authenticate with gh auth login",
  );
  const viewer = (
    JSON.parse(auth.split(/\r?\n\r?\n/, 2)[1]!) as { login: string }
  ).login;
  const scopes = /^x-oauth-scopes:[ \t]*([^\r\n]*)/im
    .exec(auth)?.[1]
    ?.trim()
    .split(/,\s*/);
  const orgOwnership = new Map<string, boolean>();
  const shared = new Map<string, string>();

  function ownsOrganization(org: string): boolean {
    if (!orgOwnership.has(org)) {
      const membership = api<{ state: string; role: string }>(
        "user/memberships/orgs/" + encode(org),
      );
      orgOwnership.set(
        org,
        membership.state === "active" && membership.role === "admin",
      );
    }
    return orgOwnership.get(org)!;
  }

  function branchHead(repo: Repository): string {
    return fullSha(
      api<{ sha: string }>(
        "repos/" + repo.full_name + "/commits/" + encode(repo.default_branch),
      ).sha,
    );
  }

  function readBlob(repo: string, sha: string): string {
    const blob = api<{ encoding: string; content: string }>(
      "repos/" + repo + "/git/blobs/" + sha,
    );
    if (blob.encoding !== "base64")
      throw new Error("Unexpected encoding for blob " + sha);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(blob.content, "base64"),
    );
  }

  function readSnapshot(repo: string, sha: string) {
    const commit = api<{ tree: { sha: string } }>(
      "repos/" + repo + "/git/commits/" + sha,
    );
    type Entry = { path: string; type: string; mode: string; sha: string };
    const trees = new Map<string, Entry[]>();
    const modes = new Map<string, string>();
    return {
      tree: commit.tree.sha,
      fileMode: (path: string) => modes.get(path) ?? "100644",
      readFile(path: string): string | undefined {
        let tree = commit.tree.sha;
        const parts = path.split("/");
        for (const [index, part] of parts.entries()) {
          if (!trees.has(tree)) {
            const data = api<{ truncated: boolean; tree: Entry[] }>(
              "repos/" + repo + "/git/trees/" + tree,
            );
            if (data.truncated)
              throw new Error("Truncated Git tree while reading " + path);
            trees.set(tree, data.tree);
          }
          const entry = trees.get(tree)!.find((item) => item.path === part);
          if (!entry) return undefined;
          if (
            index === parts.length - 1 &&
            entry.type === "blob" &&
            /^100(644|755)$/.test(entry.mode)
          ) {
            modes.set(path, entry.mode);
            return readBlob(repo, entry.sha);
          }
          if (index === parts.length - 1 || entry.type !== "tree") {
            throw new Error(
              path + " must be a regular file under ordinary directories.",
            );
          }
          tree = entry.sha;
        }
      },
    };
  }

  const sharedSnapshots = new Map<string, ReturnType<typeof readSnapshot>>();
  return {
    viewer,
    listRepositories(owner: string, organization: boolean): string[] {
      if (organization && !ownsOrganization(owner))
        throw new Error("Organization owner access is required.");
      const endpoint = organization
        ? "orgs/" + encode(owner) + "/repos?type=all"
        : "user/repos?affiliation=owner";
      const result = checked(
        runGh([
          "api",
          "--hostname",
          "github.com",
          "--paginate",
          "--slurp",
          endpoint + "&per_page=100",
        ]),
        "List repositories",
      );
      return (JSON.parse(result) as Repository[][])
        .flat()
        .filter(
          (repo) => !repo.archived && !repo.disabled && repo.default_branch,
        )
        .map((repo) => repo.full_name)
        .sort();
    },
    defaultSha(): string {
      return fullSha(
        api<{ sha: string }>("repos/" + actionRepository + "/commits/codex")
          .sha,
      );
    },
    readShared(sha: string, flow: Flow): string {
      const path = sharedPath(flow);
      const key = sha + ":" + path;
      if (!shared.has(key)) {
        if (!sharedSnapshots.has(sha))
          sharedSnapshots.set(
            sha,
            readSnapshot(actionRepository, fullSha(sha)),
          );
        const source = sharedSnapshots.get(sha)!.readFile(path);
        if (source === undefined)
          throw new Error(
            path + " is missing at " + sha + " in " + actionRepository,
          );
        shared.set(key, source);
      }
      return shared.get(key)!;
    },
    readTarget(name: string, write: boolean) {
      const repo = api<Repository>("repos/" + name);
      validateRepository(repo, viewer, ownsOrganization);
      if (write && !repo.permissions?.push)
        throw new Error(
          "gh needs repository contents and pull request write access.",
        );
      if (
        write &&
        scopes?.some(Boolean) &&
        (!scopes.includes("workflow") ||
          (!scopes.includes("repo") &&
            !(repo.visibility === "public" && scopes.includes("public_repo"))))
      ) {
        throw new Error(
          "Refresh gh credentials with workflow and repo scopes (public_repo suffices for public repositories).",
        );
      }
      const head = branchHead(repo);
      return { repo, head, ...readSnapshot(repo.full_name, head) };
    },
    createDraft(
      target: {
        repo: Repository;
        tree: string;
        head: string;
        fileMode: (path: string) => string;
      },
      changes: readonly Change[],
      title: string,
    ) {
      const { repo, tree, head } = target;
      const prefix = "repos/" + repo.full_name;
      // Create immutable objects before creating the branch. GitHub checks the token's
      // Contents, Workflows and Pull requests permissions on the corresponding writes.
      const next = api<{ sha: string }>(prefix + "/git/trees", {
        base_tree: tree,
        tree: changes.map(({ path, after }) => ({
          path,
          mode: target.fileMode(path),
          type: "blob",
          content: after,
        })),
      });
      const commit = api<{ sha: string }>(prefix + "/git/commits", {
        message: title,
        tree: next.sha,
        parents: [head],
      });
      if (branchHead(repo) !== head)
        throw new Error(
          "The default branch advanced. Rerun to plan against the latest revision.",
        );
      const branch = "branch-agent-rollout-" + randomUUID();
      api(prefix + "/git/refs", {
        ref: "refs/heads/" + branch,
        sha: commit.sha,
      });
      const pulls = prefix + "/pulls";
      let result: GhResult | undefined;
      try {
        result = runGh(
          [
            "api",
            "--hostname",
            "github.com",
            "--include",
            pulls,
            "--method",
            "POST",
            "--input",
            "-",
          ],
          {
            title,
            head: branch,
            base: repo.default_branch,
            draft: true,
            body: "Review the workflow changes and pinned action-repository commit before merging.",
          },
        );
        const response = checked(result, pulls).split(/\r?\n\r?\n/, 2)[1];
        const { html_url: url } = JSON.parse(response!) as {
          html_url?: string;
        };
        if (!url) throw new Error("GitHub returned no pull request URL.");
        return url;
      } catch (error) {
        const failure =
          "Draft PR creation failed for " +
          branch +
          ". " +
          (error instanceof Error ? error.message : String(error));
        try {
          // A rejected credential may also lack permission to list PRs. For a
          // lost or ambiguous response, check whether GitHub created the PR.
          if (!/^HTTP\/\S+ (?:401|403|404)\b/.test(result?.output ?? "")) {
            const existing = api<{ html_url: string }[]>(
              pulls +
                "?state=all&head=" +
                encode(repo.owner.login + ":" + branch),
            );
            if (existing[0]) return existing[0].html_url;
          }
          const ref = "heads/" + branch;
          const current = api<{ object: { sha: string } }>(
            prefix + "/git/ref/" + ref,
          );
          if (current.object.sha !== commit.sha) {
            throw new Error("The rollout branch moved after it was created.");
          }
          checked(
            runGh([
              "api",
              "--hostname",
              "github.com",
              prefix + "/git/refs/" + ref,
              "--method",
              "DELETE",
            ]),
            "Delete rollout branch",
          );
        } catch (cleanupError) {
          throw new Error(
            failure +
              " Check branch " +
              branch +
              " before retrying. Cleanup failed: " +
              (cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError)),
            { cause: error },
          );
        }
        throw new Error(
          failure +
            " Deleted the rollout branch. Check Pull requests write access before retrying.",
          { cause: error },
        );
      }
    },
  };
}
