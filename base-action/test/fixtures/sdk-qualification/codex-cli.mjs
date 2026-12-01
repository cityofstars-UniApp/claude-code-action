#!/usr/bin/env bun
/**
 * Fake Codex CLI for the SDK transmission qualification test.
 *
 * `@openai/codex-sdk` 0.172.0 takes a single executable path and always
 * spawns it with `exec --experimental-json ...`; it has no JavaScript entry
 * point and no runtime selector. On Windows a `.mjs` path cannot be spawned
 * directly, so `codex-preload.cjs` is loaded with `NODE_OPTIONS=--require`
 * and redirects the entry module (the `exec` token) to this file. The proxy
 * therefore consumes exactly one SDK argument; `fake-cli.mjs` records it.
 *
 * See `fake-cli.mjs` for what is (and is not) proven by a fake CLI.
 */
import { runCodexCli } from "./fake-cli.mjs";

runCodexCli();
