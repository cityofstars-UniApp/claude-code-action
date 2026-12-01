/**
 * Entry proxy for the fake Codex CLI.
 *
 * `@openai/codex-sdk` 0.172.0 spawns one executable with
 * `exec --experimental-json ...` and offers no way to pass a script plus
 * runtime, so a Windows test cannot spawn `codex-cli.mjs` directly. This file
 * is preloaded into the runtime with `NODE_OPTIONS=--require`; it redirects the
 * entry module (the `exec` token, already resolved to a path by the runtime)
 * to `codex-cli.mjs` and leaves every other resolution untouched.
 *
 * It needs a Node.js that supports `module.registerHooks` (Node 22.15+/23.5+);
 * the qualification test skips the Codex cases and says so when it cannot find
 * one. Nothing here patches the SDK.
 */
const { registerHooks } = require("node:module");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const fixturePath = join(__dirname, "codex-cli.mjs");
const entrySpecifier = process.argv[1];

if (typeof registerHooks !== "function") {
  process.stderr.write(
    "sdk-qualification codex proxy: this Node.js has no module.registerHooks\n",
  );
  process.exit(2);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const isEntry =
      specifier === entrySpecifier || /(^|[\\/])exec(\.exe)?$/.test(specifier);
    if (isEntry) {
      return {
        url: pathToFileURL(fixturePath).href,
        format: "module",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
