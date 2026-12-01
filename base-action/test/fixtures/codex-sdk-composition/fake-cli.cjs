/**
 * Fake Codex CLI for `codex-sdk-composition.test.ts`.
 *
 * The real pinned `@openai/codex-sdk` spawns exactly one native executable with
 * `exec --experimental-json ...`; it has no JavaScript entry point and no
 * runtime selector. The controlled composition environment only forwards an
 * allow list of names, so it strips `NODE_OPTIONS` and a `--require` preload
 * cannot be injected through the public API. Instead the test points the fixed
 * native entry at a real `node` binary and lays this file down next to it as the
 * extensionless `exec` script Node executes from the inherited working
 * directory. Nothing here patches the SDK.
 *
 * `spec.json` (also next to this file) carries the scenario and the capture
 * prefix, because the controlled environment does not forward arbitrary test
 * variables:
 *   - success:               thread/turn/answer/completed, then exit 0.
 *   - exit-after-completed:  the same events, then exit 3 with stderr.
 *   - hang:                  emit nothing and stay alive until the SDK abort
 *                            (or the 30s hard stop) ends this process.
 *
 * Every scenario records its own PID so a cancellation test can probe the real
 * child with `process.kill(pid, 0)`. The hard stop writes
 * `<capture>.safety-exit` before exiting, so a self-stop can never be read as
 * the SDK having cancelled the child.
 */
const fs = require("node:fs");
const path = require("node:path");

const spec = JSON.parse(
  fs.readFileSync(path.join(__dirname, "spec.json"), "utf8"),
);
const capture = spec.capture;
const scenario = spec.scenario;

/** Hard stop so a missed kill cannot leak this process past the test. */
const HANG_SAFETY_TIMEOUT_MS = 30_000;

fs.writeFileSync(
  `${capture}.pid`,
  JSON.stringify({ pid: process.pid, at: Date.now() }),
);

const heartbeat = setInterval(() => {
  fs.writeFileSync(`${capture}.heartbeat`, JSON.stringify({ at: Date.now() }));
}, 100);
heartbeat.unref();

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  fs.writeFileSync(`${capture}.prompt.txt`, prompt);
  fs.writeFileSync(
    `${capture}.env.json`,
    JSON.stringify({
      CODEX_HOME: process.env.CODEX_HOME ?? null,
      HOME: process.env.HOME ?? null,
      PATH: process.env.PATH ?? null,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
    }),
  );

  // The hang scenario is ended by the SDK abort (or the hard stop) only.
  if (scenario === "hang") return;

  emit({
    type: "thread.started",
    thread_id: spec.threadId ?? "thread-fake-1",
  });
  emit({ type: "turn.started" });
  emit({
    type: "item.completed",
    item: {
      id: "item-1",
      type: "agent_message",
      text: spec.answer ?? "fake answer",
    },
  });
  emit({
    type: "turn.completed",
    usage: {
      input_tokens: 3,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 5,
      reasoning_output_tokens: 0,
    },
  });

  if (scenario === "exit-after-completed") {
    process.stderr.write("fake codex cli: exiting after turn.completed\n");
    process.stdout.write("", () => process.exit(3));
    return;
  }
  process.stdout.write("", () => process.exit(0));
});

if (scenario === "hang") {
  // Ref'd on purpose: it keeps the process alive and is the documented,
  // observable self-stop that must not be mistaken for cancellation.
  setTimeout(() => {
    fs.writeFileSync(
      `${capture}.safety-exit`,
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    );
    process.exit(9);
  }, HANG_SAFETY_TIMEOUT_MS);
}
