#!/usr/bin/env bun

import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  createRunOwnedPromptFile,
  preparePrompt,
  removeRunOwnedPromptFile,
  RUN_OWNED_PROMPT_FILENAME,
  type PreparePromptInput,
} from "../src/prepare-prompt";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import * as fsPromises from "fs/promises";
import { readFile, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

describe("preparePrompt integration tests", () => {
  let directory: string;
  let savedRunnerTemp: string | undefined;

  beforeEach(() => {
    savedRunnerTemp = process.env.RUNNER_TEMP;
    directory = mkdtempSync(join(tmpdir(), "legacy prompt "));
    process.env.RUNNER_TEMP = directory;
  });

  afterEach(() => {
    if (savedRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = savedRunnerTemp;
    rmSync(directory, { recursive: true, force: true });
  });

  test("should create temporary prompt file when only prompt is provided", async () => {
    const input: PreparePromptInput = {
      prompt: "This is a test prompt",
      promptFile: "",
    };

    const config = await preparePrompt(input);

    expect(config.path).toBe(join(directory, "claude-action", "prompt.txt"));
    expect(config.type).toBe("inline");

    const fileContent = await readFile(config.path, "utf-8");
    expect(fileContent).toBe("This is a test prompt");

    const fileStat = await stat(config.path);
    expect(fileStat.size).toBeGreaterThan(0);
  });

  test("writes to the OS temp directory without RUNNER_TEMP", async () => {
    const tempVariables = ["TMPDIR", "TMP", "TEMP"] as const;
    const savedTemp = tempVariables.map(
      (name) => [name, process.env[name]] as const,
    );
    try {
      for (const name of tempVariables) process.env[name] = directory;
      delete process.env.RUNNER_TEMP;
      expect(tmpdir()).toBe(directory);

      const config = await preparePrompt({
        prompt: "Local prompt",
        promptFile: "",
      });

      expect(config.path).toBe(join(directory, "claude-action", "prompt.txt"));
      expect(await readFile(config.path, "utf8")).toBe("Local prompt");
    } finally {
      for (const [name, value] of savedTemp) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("should use existing file when promptFile is provided", async () => {
    const testFilePath = join(directory, "test-prompt.txt");
    await writeFile(testFilePath, "Prompt from file");

    const input: PreparePromptInput = {
      prompt: "",
      promptFile: testFilePath,
    };

    const config = await preparePrompt(input);

    expect(config.path).toBe(testFilePath);
    expect(config.type).toBe("file");
  });

  test("should fail when neither prompt nor promptFile is provided", async () => {
    const input: PreparePromptInput = {
      prompt: "",
      promptFile: "",
    };

    await expect(preparePrompt(input)).rejects.toThrow(
      "Neither 'prompt' nor 'prompt_file' was provided",
    );
  });

  test("should fail when promptFile points to non-existent file", async () => {
    const input: PreparePromptInput = {
      prompt: "",
      promptFile: join(directory, "non-existent-file.txt"),
    };

    await expect(preparePrompt(input)).rejects.toThrow(
      `Prompt file '${input.promptFile}' does not exist.`,
    );
  });

  test("should fail when prompt is empty", async () => {
    const emptyFilePath = join(directory, "empty-prompt.txt");
    await writeFile(emptyFilePath, "");

    const input: PreparePromptInput = {
      prompt: "",
      promptFile: emptyFilePath,
    };

    await expect(preparePrompt(input)).rejects.toThrow("Prompt file is empty");
  });

  test("should fail when both prompt and promptFile are provided", async () => {
    const testFilePath = join(directory, "test-prompt.txt");
    await writeFile(testFilePath, "Prompt from file");

    const input: PreparePromptInput = {
      prompt: "This should cause an error",
      promptFile: testFilePath,
    };

    await expect(preparePrompt(input)).rejects.toThrow(
      "Both 'prompt' and 'prompt_file' were provided. Please specify only one.",
    );
  });
});

describe("run-owned prompt file", () => {
  const directories: string[] = [];

  function makeRunDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "run-prompt-"));
    directories.push(directory);
    return directory;
  }

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("creates the prompt exclusively and removes only that file", async () => {
    const directory = makeRunDirectory();
    const created: string[] = [];

    const prompt = await createRunOwnedPromptFile({
      directory,
      prompt: "private prompt",
      onCreated: () => created.push(RUN_OWNED_PROMPT_FILENAME),
    });

    expect(prompt.path).toBe(join(directory, RUN_OWNED_PROMPT_FILENAME));
    expect(created).toEqual([RUN_OWNED_PROMPT_FILENAME]);
    expect(await readFile(prompt.path, "utf8")).toBe("private prompt");

    await removeRunOwnedPromptFile(prompt.path);
    expect(existsSync(prompt.path)).toBe(false);
  });

  test("never overwrites a file this call did not create", async () => {
    const directory = makeRunDirectory();
    const foreign = join(directory, RUN_OWNED_PROMPT_FILENAME);
    writeFileSync(foreign, "foreign prompt");
    let created = false;

    await expect(
      createRunOwnedPromptFile({
        directory,
        prompt: "private prompt",
        onCreated: () => {
          created = true;
        },
      }),
    ).rejects.toMatchObject({ code: "EEXIST" });

    // A failed exclusive create is not ours to remove.
    expect(created).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(await readFile(foreign, "utf8")).toBe("foreign prompt");
  });

  test("signals creation before writing so a partial write can be removed", async () => {
    const directory = makeRunDirectory();
    const target = join(directory, RUN_OWNED_PROMPT_FILENAME);
    const realOpen = fsPromises.open;
    const openSpy = spyOn(fsPromises, "open").mockImplementation((async (
      path: Parameters<typeof fsPromises.open>[0],
      flags: Parameters<typeof fsPromises.open>[1],
      mode: Parameters<typeof fsPromises.open>[2],
    ) => {
      const handle = await realOpen(path, flags, mode);
      return {
        writeFile: async (data: string) => {
          await handle.writeFile(data, "utf8");
          throw new Error("disk full after a partial write");
        },
        close: () => handle.close(),
      };
    }) as unknown as typeof fsPromises.open);

    let created = false;
    try {
      await expect(
        createRunOwnedPromptFile({
          directory,
          prompt: "partial prompt",
          onCreated: () => {
            created = true;
          },
        }),
      ).rejects.toThrow("disk full after a partial write");
    } finally {
      openSpy.mockRestore();
    }

    expect(created).toBe(true);
    // The partial file is left for the registered cleanup to delete.
    expect(existsSync(target)).toBe(true);
    await removeRunOwnedPromptFile(target);
    expect(existsSync(target)).toBe(false);
  });

  test("removal ignores a missing file but reports other failures", async () => {
    const directory = makeRunDirectory();
    await removeRunOwnedPromptFile(join(directory, RUN_OWNED_PROMPT_FILENAME));

    const held = join(directory, RUN_OWNED_PROMPT_FILENAME);
    mkdirSync(held);
    await expect(removeRunOwnedPromptFile(held)).rejects.toBeDefined();
  });

  test("rejects a relative directory and an empty prompt", async () => {
    const directory = makeRunDirectory();
    await expect(
      createRunOwnedPromptFile({
        directory: "relative",
        prompt: "private prompt",
        onCreated: () => {},
      }),
    ).rejects.toThrow("absolute path");
    await expect(
      createRunOwnedPromptFile({
        directory,
        prompt: "   ",
        onCreated: () => {},
      }),
    ).rejects.toThrow("Prompt is empty");
  });
});
