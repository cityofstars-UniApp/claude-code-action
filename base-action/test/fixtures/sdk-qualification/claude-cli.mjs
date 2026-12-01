#!/usr/bin/env bun
/**
 * Fake Claude Code CLI for the SDK transmission qualification test.
 *
 * The real `@anthropic-ai/claude-agent-sdk` launches this file because
 * `pathToClaudeCodeExecutable` ends in `.mjs`, which makes the SDK run it with
 * its default JavaScript runtime. See `fake-cli.mjs` for what is (and is not)
 * proven by a fake CLI.
 */
import { runClaudeLikeCli } from "./fake-cli.mjs";

runClaudeLikeCli("claude");
