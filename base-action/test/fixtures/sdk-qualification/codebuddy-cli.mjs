#!/usr/bin/env bun
/**
 * Fake CodeBuddy CLI for the SDK transmission qualification test.
 *
 * The real `@tencent-ai/agent-sdk` launches this file through the runtime it
 * resolves for `pathToCodebuddyCode`, because the path does not end in `.exe`.
 * See `fake-cli.mjs` for what is (and is not) proven by a fake CLI.
 */
import { runClaudeLikeCli } from "./fake-cli.mjs";

runClaudeLikeCli("codebuddy");
