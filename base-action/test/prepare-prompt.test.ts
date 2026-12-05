#!/usr/bin/env bun

import { describe, test, expect, afterEach, spyOn } from "bun:test";
import {
  createRunOwnedPromptFile,
  removeRunOwnedPromptFile,
  RUN_OWNED_PROMPT_FILENAME,
} from "../src/prepare-prompt";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import * as fsPromises from "fs/promises";
import { readFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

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
