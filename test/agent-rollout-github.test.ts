import { expect, test } from "bun:test";
import { actionRepository, callerPath } from "../scripts/agent-caller-paths";
import { github } from "../scripts/agent-rollout-github";

const repo = "owner/target";
const targetPrefix = "repos/" + repo;
const sharedPrefix = "repos/" + actionRepository;
const targetHead = "1".repeat(40);
const firstPin = "2".repeat(40);
const secondPin = "3".repeat(40);
const rolloutCommit = "4".repeat(40);
const newPath = callerPath("pr-review");
const draftUrl = "https://github.com/" + repo + "/pull/123";
const newCaller = "name: Agent pr-review\r\n";
const changes = [
  { path: newPath, before: "name: Old caller\r\n", after: newCaller },
];

function fakeGh(
  options: {
    owner?: string;
    push?: boolean;
    prResult?: "denied" | "lost" | "lost-after-creation";
    branchMoved?: boolean;
    baseMoved?: boolean;
  } = {},
) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const treeEntry = (path: string, sha: string, mode = "040000") => ({
    path,
    sha,
    mode,
    type: mode === "040000" ? "tree" : "blob",
  });
  const targetReads: Record<string, unknown> = {
    [targetPrefix]: {
      full_name: repo,
      owner: { login: options.owner ?? "owner", type: "User" },
      default_branch: "main",
      visibility: "public",
      archived: false,
      disabled: false,
      permissions: { push: options.push ?? true },
    },
    [targetPrefix + "/git/commits/" + targetHead]: {
      tree: { sha: "target-root" },
    },
    [targetPrefix + "/git/trees/target-root"]: {
      tree: [treeEntry(".github", "target-dotgithub")],
    },
    [targetPrefix + "/git/trees/target-dotgithub"]: {
      tree: [treeEntry("workflows", "target-workflows")],
    },
    [targetPrefix + "/git/trees/target-workflows"]: {
      tree: [treeEntry("agent-pr-review.yml", "old-caller", "100755")],
    },
    [targetPrefix + "/git/blobs/old-caller"]: {
      encoding: "base64",
      content: Buffer.from(changes[0]!.before).toString("base64"),
    },
    [sharedPrefix + "/commits/codex"]: { sha: secondPin },
  };
  for (const [id, sha] of [
    ["old", firstPin],
    ["new", secondPin],
  ] as const) {
    const root = id + "-root";
    const dotGithub = id + "-dotgithub";
    const workflows = id + "-workflows";
    const blob = id + "-workflow";
    Object.assign(targetReads, {
      [sharedPrefix + "/git/commits/" + sha]: { tree: { sha: root } },
      [sharedPrefix + "/git/trees/" + root]: {
        tree: [treeEntry(".github", dotGithub)],
      },
      [sharedPrefix + "/git/trees/" + dotGithub]: {
        tree: [treeEntry("workflows", workflows)],
      },
      [sharedPrefix + "/git/trees/" + workflows]: {
        tree: [treeEntry("pr-review.yml", blob, "100644")],
      },
      [sharedPrefix + "/git/blobs/" + blob]: {
        encoding: "base64",
        content: Buffer.from("name: " + id).toString("base64"),
      },
    });
  }
  const json = (value: unknown) => ({
    ok: true,
    output: JSON.stringify(value),
    error: "",
  });
  let branch: string | undefined;
  let headReads = 0;
  function runGh(args: string[], body?: unknown) {
    expect(args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
    const path = args[args[3] === "--include" ? 4 : 3]!;
    const methodIndex = args.indexOf("--method");
    const method = methodIndex === -1 ? "GET" : args[methodIndex + 1]!;
    requests.push({ method, path, body });
    if (path === "user" && method === "GET") {
      return {
        ok: true,
        output: 'HTTP/2.0 200 OK\r\n\r\n{"login":"owner"}',
        error: "",
      };
    }
    if (method === "GET") {
      if (path === targetPrefix + "/commits/main") {
        headReads++;
        return json({
          sha: options.baseMoved && headReads > 1 ? secondPin : targetHead,
        });
      }
      if (path === targetPrefix + "/git/ref/heads/" + branch) {
        return json({
          object: { sha: options.branchMoved ? secondPin : rolloutCommit },
        });
      }
      if (
        path ===
        targetPrefix +
          "/pulls?state=all&head=" +
          encodeURIComponent("owner:" + branch)
      ) {
        return json(
          options.prResult === "lost-after-creation"
            ? [{ html_url: draftUrl }]
            : [],
        );
      }
      if (Object.hasOwn(targetReads, path)) return json(targetReads[path]);
    }
    if (method === "POST") {
      expect(args.slice(-2)).toEqual(["--input", "-"]);
      switch (path) {
        case targetPrefix + "/git/trees":
          return json({ sha: "updated-tree" });
        case targetPrefix + "/git/commits":
          return json({ sha: rolloutCommit });
        case targetPrefix + "/git/refs":
          branch = (body as { ref: string }).ref.slice("refs/heads/".length);
          return json({});
        case targetPrefix + "/pulls":
          expect(args).toContain("--include");
          if (options.prResult === "denied") {
            return {
              ok: false,
              output: "HTTP/2.0 403 Forbidden\r\n\r\n{}",
              error:
                "gh: Resource not accessible by personal access token (HTTP 403)",
            };
          }
          if (
            options.prResult === "lost" ||
            options.prResult === "lost-after-creation"
          ) {
            return { ok: false, output: "", error: "gh: connection reset" };
          }
          return {
            ok: true,
            output:
              "HTTP/2.0 201 Created\r\n\r\n" +
              JSON.stringify({ html_url: draftUrl }),
            error: "",
          };
      }
    }
    if (
      method === "DELETE" &&
      path === targetPrefix + "/git/refs/heads/" + branch
    ) {
      return { ok: true, output: "", error: "" };
    }
    throw new Error("Unexpected gh request " + method + " " + path);
  }

  return { client: github(runGh), requests, branch: () => branch };
}

test("reads shared workflows at the requested commits and sends a draft anchored to the planned target tree", () => {
  const fake = fakeGh();
  expect(fake.client.defaultSha()).toBe(secondPin);
  expect(fake.client.readShared(firstPin, "pr-review")).toBe("name: old");
  expect(fake.client.readShared(secondPin, "pr-review")).toBe("name: new");

  const target = fake.client.readTarget(repo, true);
  expect(target.readFile(newPath)).toBe(changes[0]!.before);
  expect(fake.requests.every(({ method }) => method === "GET")).toBe(true);
  expect(fake.client.createDraft(target, changes, "Sync Agent workflow")).toBe(
    draftUrl,
  );
  expect(fake.branch()).toMatch(/^branch-agent-rollout-[a-f0-9-]+$/);
  expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([
    {
      method: "POST",
      path: targetPrefix + "/git/trees",
      body: {
        base_tree: "target-root",
        tree: [
          { path: newPath, mode: "100755", type: "blob", content: newCaller },
        ],
      },
    },
    {
      method: "POST",
      path: targetPrefix + "/git/commits",
      body: {
        message: "Sync Agent workflow",
        tree: "updated-tree",
        parents: [targetHead],
      },
    },
    {
      method: "POST",
      path: targetPrefix + "/git/refs",
      body: { ref: "refs/heads/" + fake.branch(), sha: rolloutCommit },
    },
    {
      method: "POST",
      path: targetPrefix + "/pulls",
      body: {
        title: "Sync Agent workflow",
        head: fake.branch(),
        base: "main",
        draft: true,
        body: expect.any(String),
      },
    },
  ]);
});

test.each([
  [{ owner: "someone-else" }, "you own"],
  [{ push: false }, "write access"],
] as const)(
  "rejects ineligible targets before reading the branch or making writes",
  (options, error) => {
    const fake = fakeGh(options);
    expect(() => fake.client.readTarget(repo, true)).toThrow(error);
    expect(fake.requests.map(({ path }) => path)).toEqual([
      "user",
      targetPrefix,
    ]);
  },
);

test("does not publish a branch if the default branch advances", () => {
  const fake = fakeGh({ baseMoved: true });
  const target = fake.client.readTarget(repo, true);
  expect(() => fake.client.createDraft(target, changes, "Sync")).toThrow(
    "default branch advanced",
  );
  expect(fake.branch()).toBeUndefined();
});

test.each(["denied", "lost"] as const)(
  "deletes the rollout branch after an unsuccessful PR request (%s)",
  (prResult) => {
    const fake = fakeGh({ prResult });
    const target = fake.client.readTarget(repo, true);
    expect(() => fake.client.createDraft(target, changes, "Sync")).toThrow(
      "Deleted the rollout branch",
    );
    expect(fake.requests.at(-1)).toEqual({
      method: "DELETE",
      path: targetPrefix + "/git/refs/heads/" + fake.branch(),
      body: undefined,
    });
  },
);

test("preserves a moved branch when cleanup cannot confirm the rollout commit", () => {
  const fake = fakeGh({ prResult: "denied", branchMoved: true });
  const target = fake.client.readTarget(repo, true);
  expect(() => fake.client.createDraft(target, changes, "Sync")).toThrow(
    "rollout branch moved",
  );
  expect(fake.requests.some(({ method }) => method === "DELETE")).toBe(false);
});

test("recovers an already-created draft when the response is lost", () => {
  const fake = fakeGh({ prResult: "lost-after-creation" });
  const target = fake.client.readTarget(repo, true);
  expect(fake.client.createDraft(target, changes, "Sync")).toBe(draftUrl);
  expect(fake.requests.some(({ method }) => method === "DELETE")).toBe(false);
});
