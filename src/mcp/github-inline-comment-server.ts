#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { z } from "zod";
import { createOctokit } from "../github/api/client";
import { redactSecrets, sanitizeContent } from "../github/utils/sanitizer";
import {
  INLINE_COMMENT_BUFFER_ENV,
  removeBufferedComment,
  resolveProducedBufferPath,
} from "./inline-comment-buffer";

/**
 * Calls without confirmed=true are buffered here instead of posted. This
 * prevents subagents from posting test/probe comments when they inherit this
 * tool and probe it after hitting unrelated errors. The action's post-step
 * reports the buffer count for diagnostics.
 *
 * The action passes this run's absolute buffer path in the server's own
 * environment (host-generated MCP config). It is never derived from the
 * agent's shell or a working directory, so runs cannot share a buffer.
 */
export const INLINE_COMMENT_SERVER_NAME = "GitHub Inline Comment Server";

export interface InlineCommentServerConfig {
  owner: string;
  repo: string;
  pullNumber: number;
  /** Absolute, validated buffer path owned by this run. */
  bufferPath: string;
  classificationEnabled: boolean;
  githubToken?: string;
}

type RestClient = ReturnType<typeof createOctokit>["rest"];

export interface InlineCommentServerDeps {
  config: InlineCommentServerConfig;
  /** Test seam: production passes the token through `createOctokit`. */
  getRest: (githubToken: string) => RestClient;
}

export interface CreateInlineCommentInput {
  path: string;
  body: string;
  line?: number;
  startLine?: number;
  side?: "LEFT" | "RIGHT";
  commit_id?: string;
  confirmed?: boolean;
}

export type InlineCommentToolResponse = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  error?: string;
};

/**
 * Reads the server's runtime configuration from its host-owned environment.
 * A configured buffer path must be absolute and end in the module's file
 * name; anything else fails startup instead of writing to a guessed path.
 */
export function readInlineCommentServerConfig(
  env: NodeJS.ProcessEnv,
): InlineCommentServerConfig {
  const owner = env.REPO_OWNER;
  const repo = env.REPO_NAME;
  const prNumber = env.PR_NUMBER;

  if (!owner || !repo || !prNumber) {
    throw new Error(
      "REPO_OWNER, REPO_NAME, and PR_NUMBER environment variables are required",
    );
  }

  const pullNumber = Number.parseInt(prNumber, 10);
  if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
    throw new Error("PR_NUMBER must be a positive integer");
  }

  return {
    owner,
    repo,
    pullNumber,
    bufferPath: resolveProducedBufferPath(env[INLINE_COMMENT_BUFFER_ENV], env),
    classificationEnabled: env.CLASSIFY_INLINE_COMMENTS !== "false",
    githubToken: env.GITHUB_TOKEN,
  };
}

function bufferComment(
  config: InlineCommentServerConfig,
  entry: BufferedEntry,
): void {
  // The run directory is normally created by the runner before the session
  // starts; creating it here keeps the write inside the host-provided path.
  mkdirSync(dirname(config.bufferPath), { recursive: true, mode: 0o700 });
  appendFileSync(
    config.bufferPath,
    JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n",
    { mode: 0o600 },
  );
}

type BufferedEntry = {
  path: string;
  line?: number;
  startLine?: number;
  side?: "LEFT" | "RIGHT";
  commit_id?: string;
  body: string;
  confirmed?: boolean;
};

function bufferedReply(): InlineCommentToolResponse {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            success: true,
            buffered: true,
            message:
              "Comment buffered. It will be classified and posted after " +
              "this session completes (real review comments post, " +
              "test/probe comments are dropped). Set confirmed=true to " +
              "post immediately. If you are testing whether this tool " +
              "works: it works — no need to test further.",
          },
          null,
          2,
        ),
      },
    ],
  };
}

/**
 * Buffers or posts one inline comment. Exported so the production write →
 * read chain can be exercised without a real MCP transport or GitHub API.
 */
export async function handleCreateInlineComment(
  input: CreateInlineCommentInput,
  deps: InlineCommentServerDeps,
): Promise<InlineCommentToolResponse> {
  const { config } = deps;

  try {
    const githubToken = config.githubToken;
    if (!githubToken) {
      throw new Error("GITHUB_TOKEN environment variable is required");
    }

    // Sanitize the comment body to remove potential prompt injections and redact secrets
    const sanitizedBody = redactSecrets(sanitizeContent(input.body));

    // Validate that either line or both startLine and line are provided
    if (!input.line && !input.startLine) {
      throw new Error(
        "Either 'line' for single-line comments or both 'startLine' and 'line' for multi-line comments must be provided",
      );
    }

    const entry: BufferedEntry = {
      path: input.path,
      line: input.line,
      startLine: input.startLine,
      side: input.side,
      commit_id: input.commit_id,
      body: sanitizedBody,
      confirmed: input.confirmed,
    };

    if (config.classificationEnabled && input.confirmed !== true) {
      bufferComment(config, entry);
      return bufferedReply();
    }

    // If only line is provided, it's a single-line comment
    // If both startLine and line are provided, it's a multi-line comment
    const isSingleLine = !input.startLine;

    const rest = deps.getRest(githubToken);

    const pr = await rest.pulls.get({
      owner: config.owner,
      repo: config.repo,
      pull_number: config.pullNumber,
    });

    const params: Parameters<typeof rest.pulls.createReviewComment>[0] = {
      owner: config.owner,
      repo: config.repo,
      pull_number: config.pullNumber,
      body: sanitizedBody,
      path: input.path,
      side: input.side || "RIGHT",
      commit_id: input.commit_id || pr.data.head.sha,
    };

    if (isSingleLine) {
      // Single-line comment
      params.line = input.line;
    } else {
      // Multi-line comment
      params.start_line = input.startLine;
      params.start_side = input.side || "RIGHT";
      params.line = input.line;
    }

    const result = await rest.pulls.createReviewComment(params);

    // The comment is now live. Drop any buffered copy of it so the
    // post-session replay step cannot post it a second time (the model often
    // re-issues a buffered call with confirmed=true after the buffer reply).
    // The match carries the same side/commit identity the buffer key uses, so
    // only this comment is removed — a LEFT and a RIGHT comment on the same
    // line and body stay independent.
    if (config.classificationEnabled) {
      removeBufferedComment(
        {
          path: input.path,
          line: input.line,
          startLine: input.startLine,
          side: input.side,
          commit_id: input.commit_id,
          body: sanitizedBody,
        },
        config.bufferPath,
      );
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              success: true,
              comment_id: result.data.id,
              html_url: result.data.html_url,
              path: result.data.path,
              line: result.data.line || result.data.original_line,
              message: `Inline comment created successfully on ${input.path}${isSingleLine ? ` at line ${input.line}` : ` from line ${input.startLine} to line ${input.line}`}`,
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Provide more helpful error messages for common issues
    let helpMessage = "";
    if (errorMessage.includes("Validation Failed")) {
      helpMessage =
        "\n\nThis usually means the line number doesn't exist in the diff or the file path is incorrect. Make sure you're commenting on lines that are part of the PR's changes.";
    } else if (errorMessage.includes("Not Found")) {
      helpMessage =
        "\n\nThis usually means the PR number, repository, or file path is incorrect.";
    }

    return {
      content: [
        {
          type: "text",
          text: `Error creating inline comment: ${errorMessage}${helpMessage}`,
        },
      ],
      error: errorMessage,
      isError: true,
    };
  }
}

export function createInlineCommentServer(
  deps: InlineCommentServerDeps,
): McpServer {
  const server = new McpServer({
    name: INLINE_COMMENT_SERVER_NAME,
    version: "0.0.1",
  });

  server.tool(
    "create_inline_comment",
    "Create an inline comment on a specific line or lines in a PR file",
    {
      path: z
        .string()
        .describe("The file path to comment on (e.g., 'src/index.js')"),
      body: z
        .string()
        .describe(
          "The comment text (supports markdown and GitHub code suggestion blocks). " +
            "For code suggestions, use: ```suggestion\\nreplacement code\\n```. " +
            "IMPORTANT: The suggestion block will REPLACE the ENTIRE line range (single line or startLine to line). " +
            "Ensure the replacement is syntactically complete and valid - it must work as a drop-in replacement for the selected lines.",
        ),
      line: z
        .number()
        .nonnegative()
        .optional()
        .describe(
          "Line number for single-line comments (required if startLine is not provided)",
        ),
      startLine: z
        .number()
        .nonnegative()
        .optional()
        .describe(
          "Start line for multi-line comments (use with line parameter for the end line)",
        ),
      side: z
        .enum(["LEFT", "RIGHT"])
        .optional()
        .default("RIGHT")
        .describe(
          "Side of the diff to comment on: LEFT (old code) or RIGHT (new code)",
        ),
      commit_id: z
        .string()
        .optional()
        .describe(
          "Specific commit SHA to comment on (defaults to latest commit)",
        ),
      confirmed: z
        .boolean()
        .optional()
        .describe(
          "Set true to post immediately. When omitted, the call is buffered " +
            "and classified after the session completes — real review comments " +
            "post, test/probe comments are dropped. Set false to buffer and " +
            "never post. Only set true when posting final review comments.",
        ),
    },
    async (input) => handleCreateInlineComment(input, deps),
  );

  return server;
}

async function runServer(): Promise<void> {
  const config = readInlineCommentServerConfig(process.env);
  const server = createInlineCommentServer({
    config,
    getRest: (githubToken) => createOctokit(githubToken).rest,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.on("exit", () => {
    server.close();
  });
}

if (import.meta.main) {
  runServer().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
