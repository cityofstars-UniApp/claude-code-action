import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  BACKEND_REGISTRATIONS,
  FLOW_REGISTRATIONS,
  FlowRegistryError,
  assertRegisteredResources,
  findBackendRegistration,
  loadFlowConfig,
  loadFlowDefinition,
  validateRegistrationCatalog,
} from "../src/flows/registry";
import { TOOL_CAPABILITIES } from "../src/flows/schema";

const repositoryRoot = resolve(import.meta.dir, "..");

describe("flow registry", () => {
  test("every registration is complete and every resource exists", async () => {
    expect(() => validateRegistrationCatalog()).not.toThrow();
    await assertRegisteredResources(repositoryRoot);
    expect(FLOW_REGISTRATIONS.map(({ id }) => id)).toEqual([
      "comment",
      "pr-review",
      "pr-review-multi",
    ]);
    for (const backend of BACKEND_REGISTRATIONS) {
      expect(backend.tools.map(({ capability }) => capability)).toEqual([
        ...TOOL_CAPABILITIES,
      ]);
    }
  });

  test("loads each checked-in configuration and resolves only registered resources", async () => {
    const comment = await loadFlowDefinition(repositoryRoot, "comment");
    expect(comment.config).toMatchObject({
      scope: ["head"],
      prompt: "comment-reply",
      output: "comment-reply@1",
      publish: "github-reply",
    });
    expect(comment.agents.subagents).toEqual([]);
    expect(comment.skills).toEqual([]);

    const review = await loadFlowDefinition(repositoryRoot, "pr-review");
    expect(review.config).toMatchObject({
      scope: ["head", "diff"],
      prompt: "pr-review",
      output: "pr-review-report@1",
      publish: "github-pr-review",
    });
    expect(review.agents.subagents.map(({ name }) => name)).toEqual([
      "test-coverage-reviewer",
    ]);
    expect(review.skills.map(({ id }) => id)).toEqual(["pr-review-checklist"]);
  });

  test("fails before execution when a declared prompt file is absent", async () => {
    const root = await mkdtemp(join(tmpdir(), "flow-registry-missing-"));
    try {
      const configPath = join(root, "config/flows/comment.yml");
      await mkdir(dirname(configPath), { recursive: true });
      await writeFile(
        configPath,
        await readFile(
          join(repositoryRoot, "config/flows/comment.yml"),
          "utf8",
        ),
      );
      await expect(loadFlowDefinition(root, "comment")).rejects.toThrow(
        "missing at flows/prompts/comment-reply.md",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects an output or publisher that is not owned by the selected flow", async () => {
    const root = await mkdtemp(join(tmpdir(), "flow-registry-owner-"));
    try {
      const configPath = join(root, "config/flows/comment.yml");
      const promptPath = join(root, "flows/prompts/comment-reply.md");
      await mkdir(dirname(configPath), { recursive: true });
      await mkdir(dirname(promptPath), { recursive: true });
      await writeFile(promptPath, "# prompt\n");
      const source = await readFile(
        join(repositoryRoot, "config/flows/comment.yml"),
        "utf8",
      );
      await writeFile(
        configPath,
        source
          .replace("output: comment-reply@1", "output: pr-review-report@1")
          .replace("publish: github-reply", "publish: github-pr-review"),
      );
      await expect(loadFlowDefinition(root, "comment")).rejects.toThrow(
        "Flow comment does not accept result publication pair pr-review-report@1/github-pr-review",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects unknown references and malformed YAML through the registry error", async () => {
    expect(() => findBackendRegistration("other" as never)).toThrow(
      FlowRegistryError,
    );
    const root = await mkdtemp(join(tmpdir(), "flow-registry-unknown-"));
    try {
      const configPath = join(root, "config/flows/comment.yml");
      await mkdir(dirname(configPath), { recursive: true });
      await writeFile(configPath, "schemaVersion: 1\nscope: [head]\n");
      await expect(loadFlowConfig(root, "comment")).rejects.toThrow(
        "config/flows/comment.yml:",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
