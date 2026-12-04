import { existsSync, statSync } from "fs";
import { mkdir, open, unlink, writeFile } from "fs/promises";
import { dirname, isAbsolute, join } from "path";
import { legacyInlinePromptPath } from "./temp-paths";

export type PreparePromptInput = {
  prompt: string;
  promptFile: string;
};

export type PreparePromptConfig = {
  type: "file" | "inline";
  path: string;
};

async function validateAndPreparePrompt(
  input: PreparePromptInput,
): Promise<PreparePromptConfig> {
  // Validate inputs
  if (!input.prompt && !input.promptFile) {
    throw new Error(
      "Neither 'prompt' nor 'prompt_file' was provided. At least one is required.",
    );
  }

  if (input.prompt && input.promptFile) {
    throw new Error(
      "Both 'prompt' and 'prompt_file' were provided. Please specify only one.",
    );
  }

  // Handle prompt file
  if (input.promptFile) {
    if (!existsSync(input.promptFile)) {
      throw new Error(`Prompt file '${input.promptFile}' does not exist.`);
    }

    // Validate that the file is not empty
    const stats = statSync(input.promptFile);
    if (stats.size === 0) {
      throw new Error(
        "Prompt file is empty. Please provide a non-empty prompt.",
      );
    }

    return {
      type: "file",
      path: input.promptFile,
    };
  }

  // Handle inline prompt
  if (!input.prompt || input.prompt.trim().length === 0) {
    throw new Error("Prompt is empty. Please provide a non-empty prompt.");
  }

  const inlinePath = legacyInlinePromptPath();
  return {
    type: "inline",
    path: inlinePath,
  };
}

async function createTemporaryPromptFile(
  prompt: string,
  promptPath: string,
): Promise<void> {
  // Create the directory path
  await mkdir(dirname(promptPath), { recursive: true });
  await writeFile(promptPath, prompt);
}

export async function preparePrompt(
  input: PreparePromptInput,
): Promise<PreparePromptConfig> {
  const config = await validateAndPreparePrompt(input);

  if (config.type === "inline") {
    await createTemporaryPromptFile(input.prompt, config.path);
  }

  return config;
}

/** The only file a run-owned prompt directory holds. */
export const RUN_OWNED_PROMPT_FILENAME = "prompt.txt";

export type RunOwnedPromptInput = {
  /** Inline agent prompt. Never empty after normalization. */
  readonly prompt: string;
  /**
   * Existing directory this run owns exclusively (its artifact run directory).
   * The caller creates and owns it; this module never picks a root.
   */
  readonly directory: string;
  /**
   * Runs synchronously once the exclusive create has succeeded, before any
   * content is written. A caller registers its cleanup here so a partially
   * written prompt is removed too.
   */
  readonly onCreated: () => void;
};

export type RunOwnedPrompt = {
  readonly path: string;
};

/**
 * Writes an inline agent prompt to a private file in the run's own directory.
 *
 * The file is created with `wx`/`0o600`, so a file this run did not create is
 * never overwritten or removed. POSIX modes are a real permission boundary on
 * Linux; on Windows a mode is not an ACL, so the caller must prove private
 * storage separately before asking for this file. The shared inline prompt path stays legacy-only.
 */
export async function createRunOwnedPromptFile(
  input: RunOwnedPromptInput,
): Promise<RunOwnedPrompt> {
  if (!isAbsolute(input.directory)) {
    throw new Error("A run-owned prompt directory must be an absolute path.");
  }
  if (!input.prompt || input.prompt.trim().length === 0) {
    throw new Error("Prompt is empty. Please provide a non-empty prompt.");
  }

  const promptPath = join(input.directory, RUN_OWNED_PROMPT_FILENAME);
  // `wx` is the exclusivity boundary: a pre-existing file (or directory) fails
  // the open before anything is written and is never ours to remove.
  const handle = await open(promptPath, "wx", 0o600);
  try {
    // The file exists because this call created it. Signal before writing so
    // the caller's cleanup also removes the file after a partial write.
    input.onCreated();
    await handle.writeFile(input.prompt, "utf8");
  } finally {
    await handle.close();
  }
  return { path: promptPath };
}

/**
 * Removes the prompt file an exclusive create produced. A missing file is
 * already clean; any other failure is reported so a critical cleanup fails
 * instead of silently leaving the prompt behind.
 */
export async function removeRunOwnedPromptFile(
  promptPath: string,
): Promise<void> {
  try {
    await unlink(promptPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}
