import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { executeManagedFakeCli } from "../src/managed-agent";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

test("waits for stdout to close before parsing fake CLI events", async () => {
  const root = await mkdtemp(join(tmpdir(), "fake-cli-stream-"));
  roots.push(root);
  const resultFile = join(root, "result.json");
  const eventsFile = join(root, "events.jsonl");
  await writeFile(
    resultFile,
    JSON.stringify({ status: "success", sessionId: "fake-session" }),
    "utf8",
  );
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveExit!: (value: { code: number; signal: null }) => void;
  const exited = new Promise<{ code: number; signal: null }>((resolve) => {
    resolveExit = resolve;
  });
  const events: unknown[] = [];
  const cli = {
    process: { stdin, stdout, stderr, once: () => undefined },
    exited,
    terminate: async () => {
      stdout.end();
      stderr.end();
    },
  };

  const execution = executeManagedFakeCli({
    cli: cli as never,
    resultFile,
    eventsFile,
    emit: async (event) => {
      events.push(event);
    },
    signal: new AbortController().signal,
  });

  const event = JSON.stringify({
    kind: "tool.finished",
    data: { tool: "Read", serverId: "fake-workspace", status: "success" },
  });
  stdout.write(event.slice(0, 12));
  resolveExit({ code: 0, signal: null });
  stdout.end(`${event.slice(12)}\n`);
  stderr.end();

  await expect(execution).resolves.toMatchObject({
    status: "success",
    session: { backend: "fake", id: "fake-session" },
  });
  expect(events).toHaveLength(1);
});
