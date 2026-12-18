import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentRunOutcome } from "../base-action/src/contracts";
import {
  NormalizedReportError,
  formatCommittedManifestContent,
  formatNormalizedReport,
  formatPartialManifestContent,
  isNormalizedManifest,
  parseCommittedEvents,
  parseNormalizedEvents,
  parseNormalizedOutcome,
  readNormalizedRunReport,
  readPartialNormalizedRunReport,
  summarizeNormalizedUsage,
} from "../src/entrypoints/normalized-report";
import { formatExecutionContent } from "../src/entrypoints/format-turns";

const ANTHROPIC_KEY = "sk-ant-api03-" + "a".repeat(32);

/**
 * File symlinks need Developer Mode or admin rights on Windows. Probed once so
 * the symlink tests skip instead of failing for a platform capability.
 */
const FILE_SYMLINKS = (() => {
  const probe = mkdtempSync(join(tmpdir(), "symlink-probe-"));
  try {
    const target = join(probe, "target");
    writeFileSync(target, "x");
    symlinkSync(target, join(probe, "link"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

type EventSpec = { kind: string; data: unknown };

function makeOutcome(
  overrides: Partial<AgentRunOutcome> = {},
): AgentRunOutcome {
  return {
    schemaVersion: 1,
    runId: "run-1",
    backend: "codex",
    status: "success",
    conclusion: "success",
    phase: "finalize",
    durationMs: 12_345,
    artifacts: {},
    ...overrides,
  };
}

function eventLine(
  seq: number,
  kind: string,
  data: unknown,
  overrides: { runId?: string; backend?: string } = {},
): string {
  return JSON.stringify({
    schemaVersion: 1,
    runId: overrides.runId ?? "run-1",
    seq,
    timestamp: "2026-12-02T00:00:00.000Z",
    backend: overrides.backend ?? "codex",
    kind,
    data,
  });
}

function committedEvents(
  outcome: AgentRunOutcome,
  adapter: EventSpec[] = [],
): string {
  const lines = [
    eventLine(1, "run.started", { backendVersion: "0.172.0" }),
    ...adapter.map((event, index) =>
      eventLine(index + 2, event.kind, event.data),
    ),
    eventLine(adapter.length + 2, "run.finished", {
      status: outcome.status,
      conclusion: outcome.conclusion,
      phase: outcome.phase,
      durationMs: outcome.durationMs,
    }),
  ];
  return lines.join("\n") + "\n";
}

type RunFixture = {
  dir: string;
  resultFile: string;
  eventsFile: string;
  outcome: AgentRunOutcome;
};

function writeRun(
  dir: string,
  options: {
    outcome?: Partial<AgentRunOutcome>;
    adapter?: EventSpec[];
    marker?: object | null;
    events?: string | false;
  } = {},
): RunFixture {
  const outcome = makeOutcome(options.outcome);
  const resultFile = join(dir, "result.json");
  const eventsFile = join(dir, "events.jsonl");

  if (options.marker !== null) {
    writeFileSync(
      join(dir, "run.meta.json"),
      JSON.stringify(
        options.marker ?? {
          schemaVersion: 1,
          runId: outcome.runId,
          backend: outcome.backend,
        },
      ),
    );
  }

  const eventsContent =
    options.events === false
      ? undefined
      : (options.events ?? committedEvents(outcome, options.adapter));
  if (eventsContent !== undefined) {
    writeFileSync(eventsFile, eventsContent);
  }

  const artifacts: { resultFile: string; eventsFile?: string } = {
    resultFile,
  };
  if (eventsContent !== undefined) artifacts.eventsFile = eventsFile;

  const committed: AgentRunOutcome = {
    ...outcome,
    artifacts: { ...artifacts, ...options.outcome?.artifacts },
  };
  writeFileSync(resultFile, JSON.stringify(committed));

  return { dir, resultFile, eventsFile, outcome: committed };
}

describe("normalized report", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "normalized-report-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const runDir = (name = "run") => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  describe("outcome parsing", () => {
    test("rejects a legacy Turn[] array instead of treating it as a manifest", () => {
      expect(() =>
        parseNormalizedOutcome([{ type: "assistant", message: {} }]),
      ).toThrow(NormalizedReportError);
    });

    test("rejects a manifest whose conclusion disagrees with its status", () => {
      const bad = { ...makeOutcome(), status: "failure" };
      expect(() => parseNormalizedOutcome(bad)).toThrow(NormalizedReportError);
    });

    test("does not retain the raw parse error as a cause", () => {
      try {
        parseNormalizedOutcome({ nope: true });
        throw new Error("expected a rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(NormalizedReportError);
        expect((error as NormalizedReportError).cause).toBeUndefined();
      }
    });

    test("recognizes a normalized manifest and not an array", () => {
      expect(isNormalizedManifest(makeOutcome())).toBe(true);
      expect(isNormalizedManifest([])).toBe(false);
      expect(isNormalizedManifest({ schemaVersion: 1 })).toBe(false);
    });
  });

  describe("partial event parsing", () => {
    const identity = { runId: "run-1", backend: "codex" as const };

    test("rejects events that belong to another run", () => {
      const content =
        eventLine(
          1,
          "message",
          { role: "assistant", text: "hi" },
          {
            runId: "run-other",
          },
        ) + "\n";
      expect(() => parseNormalizedEvents(content, identity)).toThrow(
        "different run",
      );
    });

    test("rejects events that belong to another backend", () => {
      const content =
        eventLine(
          1,
          "message",
          { role: "assistant", text: "hi" },
          {
            backend: "codebuddy",
          },
        ) + "\n";
      expect(() => parseNormalizedEvents(content, identity)).toThrow(
        "different backend",
      );
    });

    test("skips a truncated trailing line and malformed middle lines", () => {
      const stream = parseNormalizedEvents(
        [
          eventLine(1, "message", { role: "assistant", text: "first" }),
          "not json",
          JSON.stringify({ schemaVersion: 1, runId: "run-1" }),
        ].join("\n") + "\n",
        identity,
      );
      expect(stream.backendEvents).toEqual([
        { kind: "message", data: { role: "assistant", text: "first" } },
      ]);
      expect(stream.warnings.length).toBe(2);
    });
  });

  describe("usage", () => {
    const parseUsage = (...lines: string[]) =>
      parseNormalizedEvents(lines.join("\n") + "\n", {
        runId: "run-1",
        backend: "codex",
      });

    test("does not add a session snapshot to a later task snapshot", () => {
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "session",
          mode: "snapshot",
          costUsd: 0.5,
          inputTokens: 100,
        }),
        eventLine(2, "usage.updated", {
          scope: "task",
          mode: "snapshot",
          costUsd: 0.4,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents)).toEqual({
        costUsd: 0.5,
        inputTokens: 100,
      });
    });

    test("sums deltas when no session snapshot exists", () => {
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "delta",
          outputTokens: 10,
        }),
        eventLine(2, "usage.updated", {
          scope: "turn",
          mode: "delta",
          outputTokens: 5,
          costUsd: 0.01,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents)).toEqual({
        outputTokens: 15,
        costUsd: 0.01,
      });
    });

    test("treats a null cost as unknown instead of zero", () => {
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "session",
          mode: "snapshot",
          costUsd: null,
        }),
      );
      expect(
        summarizeNormalizedUsage(stream.backendEvents).costUsd,
      ).toBeUndefined();
    });

    test("sums turn snapshots that belong to different turns", () => {
      // A new turn always shows up as at least one message/tool/file event.
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 100,
          outputTokens: 10,
        }),
        eventLine(2, "message", { role: "assistant", text: "second turn" }),
        eventLine(3, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 200,
          outputTokens: 20,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents)).toEqual({
        inputTokens: 300,
        outputTokens: 30,
      });
    });

    test("replaces a repeated turn snapshot with no activity in between", () => {
      // Same turn reported twice (partial, then final): summing would double
      // count it, and the contract carries no turn id to detect that directly.
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 100,
          outputTokens: 10,
        }),
        eventLine(2, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 120,
          outputTokens: 12,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents)).toEqual({
        inputTokens: 120,
        outputTokens: 12,
      });
    });

    test("a repeat snapshot keeps the turns that were already banked", () => {
      // Regression: replacing the repeat must correct only the current turn.
      // 10 (turn 1) + 25 (turn 2, re-reported) = 35, not 25.
      const stream = parseUsage(
        eventLine(1, "message", { role: "assistant", text: "turn 1" }),
        eventLine(2, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 10,
        }),
        eventLine(3, "message", { role: "assistant", text: "turn 2" }),
        eventLine(4, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 20,
        }),
        eventLine(5, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 25,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents).inputTokens).toBe(
        35,
      );
    });

    test("a repeat snapshot does not discard an independent delta", () => {
      // The delta is an increment, not part of the snapshot: replacing the
      // turn's snapshot must keep it (10 corrected to 25, plus delta 5).
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          outputTokens: 10,
        }),
        eventLine(2, "usage.updated", {
          scope: "turn",
          mode: "delta",
          outputTokens: 5,
        }),
        eventLine(3, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          outputTokens: 25,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents).outputTokens).toBe(
        30,
      );
    });

    test("a repeat snapshot after a tool call keeps both turns", () => {
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          outputTokens: 7,
        }),
        eventLine(2, "tool.finished", { tool: "shell", status: "success" }),
        eventLine(3, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          outputTokens: 11,
        }),
        eventLine(4, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          outputTokens: 13,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents).outputTokens).toBe(
        20,
      );
    });

    test("tool activity between turn snapshots means a new turn", () => {
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 100,
          outputTokens: 10,
        }),
        eventLine(2, "tool.started", { tool: "Bash" }),
        eventLine(3, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          inputTokens: 100,
          outputTokens: 10,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents)).toEqual({
        inputTokens: 200,
        outputTokens: 20,
      });
    });

    test("keeps summing turn deltas even without activity in between", () => {
      // Deltas are increments by definition, not a re-reported snapshot.
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "delta",
          outputTokens: 10,
        }),
        eventLine(2, "usage.updated", {
          scope: "turn",
          mode: "delta",
          outputTokens: 10,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents)).toEqual({
        outputTokens: 20,
      });
    });

    test("does not add turn snapshots on top of a session snapshot", () => {
      const stream = parseUsage(
        eventLine(1, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          costUsd: 0.3,
        }),
        eventLine(2, "usage.updated", {
          scope: "session",
          mode: "snapshot",
          costUsd: 0.5,
        }),
        eventLine(3, "message", { role: "assistant", text: "more" }),
        eventLine(4, "usage.updated", {
          scope: "turn",
          mode: "snapshot",
          costUsd: 0.2,
        }),
      );
      expect(summarizeNormalizedUsage(stream.backendEvents)).toEqual({
        costUsd: 0.5,
      });
    });
  });

  describe("rendering", () => {
    test("takes status and duration from the outcome, not from the events", () => {
      const report = formatNormalizedReport({
        outcome: makeOutcome({ status: "failure", conclusion: "failure" }),
        events: [],
        usage: {},
        warnings: [],
      });
      expect(report).toContain("**Status:** ❌ Failure");
      expect(report).toContain("**Duration:** 12.3s");
      expect(report).toContain("**Cost:** unknown");
      expect(report).not.toContain("$0.0000");
    });

    test("shows a known cost with four decimals", () => {
      const known = formatNormalizedReport({
        outcome: makeOutcome(),
        events: [],
        usage: { costUsd: 0.1234, inputTokens: 10, outputTokens: 4 },
        warnings: [],
      });
      expect(known).toContain("**Cost:** $0.1234");
      expect(known).toContain("**Tokens:** 10 input, 4 output");
    });

    test("redacts credentials from messages, final text and warnings", () => {
      const report = formatNormalizedReport({
        outcome: makeOutcome({ finalText: `final ${ANTHROPIC_KEY}` }),
        events: [
          {
            kind: "message",
            data: { role: "assistant", text: `token ${ANTHROPIC_KEY}` },
          },
        ],
        usage: {},
        warnings: [`leaked ${ANTHROPIC_KEY}`],
      });
      expect(report).not.toContain(ANTHROPIC_KEY);
      expect(report).toContain("[REDACTED_ANTHROPIC_KEY]");
    });

    test("does not render finalText twice when it repeats the last assistant message", () => {
      const text = "the answer";
      const report = formatNormalizedReport({
        outcome: makeOutcome({ finalText: text }),
        events: [{ kind: "message", data: { role: "assistant", text } }],
        usage: {},
        warnings: [],
      });
      expect(report.split(text)).toHaveLength(2);
      expect(report).not.toContain("### Final answer");
    });

    test("renders tool activity and file changes from normalized events", () => {
      const stream = parseNormalizedEvents(
        [
          eventLine(1, "tool.started", { tool: "shell" }),
          eventLine(2, "tool.finished", {
            tool: "shell",
            status: "success",
            exitCode: 0,
          }),
          eventLine(3, "file.changed", {
            path: "src/a.ts",
            change: "modified",
          }),
        ].join("\n") + "\n",
        { runId: "run-1", backend: "codex" },
      );
      const report = formatNormalizedReport({
        outcome: makeOutcome(),
        events: stream.backendEvents,
        usage: {},
        warnings: stream.warnings,
      });
      expect(report).toContain("`shell` started");
      expect(report).toContain("`shell` success (exit 0)");
      expect(report).toContain("`src/a.ts` (modified)");
    });
  });

  describe("committed reader", () => {
    test("verifies the marker, manifest and terminal event together", () => {
      const fixture = writeRun(runDir(), {
        adapter: [
          {
            kind: "message",
            data: { role: "assistant", text: "hello" },
          },
          {
            kind: "usage.updated",
            data: { scope: "session", mode: "snapshot", costUsd: 0.25 },
          },
        ],
      });

      const report = readNormalizedRunReport({
        resultFile: fixture.resultFile,
        expectedRunId: "run-1",
      });
      expect(report.outcome.runId).toBe("run-1");
      expect(report.events).toHaveLength(2);
      expect(report.usage.costUsd).toBe(0.25);
      expect(formatNormalizedReport(report)).toContain("hello");
    });

    test("rejects a manifest for a different expected run", () => {
      const fixture = writeRun(runDir());
      expect(() =>
        readNormalizedRunReport({
          resultFile: fixture.resultFile,
          expectedRunId: "run-other",
        }),
      ).toThrow("different run");
    });

    test("rejects a manifest that points at a different result file", () => {
      const fixture = writeRun(runDir("a"));
      const other = writeRun(runDir("b"));
      const content = JSON.stringify({
        ...fixture.outcome,
        artifacts: {
          ...fixture.outcome.artifacts,
          resultFile: other.resultFile,
        },
      });

      expect(() =>
        formatCommittedManifestContent(content, {
          resultFile: fixture.resultFile,
        }),
      ).toThrow("different result file");
    });

    test("rejects a relative or misfiled result path", () => {
      const dir = runDir();
      writeRun(dir);
      writeFileSync(join(dir, "copy.json"), "{}");

      expect(() =>
        readNormalizedRunReport({
          resultFile: "result.json",
          expectedRunId: "run-1",
        }),
      ).toThrow("absolute result.json");
      expect(() =>
        readNormalizedRunReport({
          resultFile: join(dir, "copy.json"),
          expectedRunId: "run-1",
        }),
      ).toThrow("absolute result.json");
    });

    test("rejects a missing or foreign run marker", () => {
      const missing = writeRun(runDir("missing"), { marker: null });
      expect(() =>
        readNormalizedRunReport({
          resultFile: missing.resultFile,
          expectedRunId: "run-1",
        }),
      ).toThrow("run marker");

      const foreign = writeRun(runDir("foreign"), {
        marker: { schemaVersion: 1, runId: "run-other", backend: "codex" },
      });
      expect(() =>
        readNormalizedRunReport({
          resultFile: foreign.resultFile,
          expectedRunId: "run-1",
        }),
      ).toThrow("different run or backend");
    });

    test("rejects events from another directory", () => {
      const fixture = writeRun(runDir("own"));
      const otherDir = runDir("other");
      const foreignEvents = join(otherDir, "events.jsonl");
      writeFileSync(foreignEvents, committedEvents(fixture.outcome));
      writeFileSync(
        fixture.resultFile,
        JSON.stringify({
          ...fixture.outcome,
          artifacts: {
            ...fixture.outcome.artifacts,
            eventsFile: foreignEvents,
          },
        }),
      );

      expect(() =>
        readNormalizedRunReport({
          resultFile: fixture.resultFile,
          expectedRunId: "run-1",
        }),
      ).toThrow("not in the result manifest's run directory");
    });

    test.skipIf(!FILE_SYMLINKS)(
      "rejects an events file symlinked in from another run directory",
      () => {
        // The lexical directory check passes here: the link itself lives in
        // the run directory. Only a realpath check catches the target.
        const fixture = writeRun(runDir("own"));
        const other = writeRun(runDir("other"));
        unlinkSync(fixture.eventsFile);
        symlinkSync(other.eventsFile, fixture.eventsFile, "file");

        expect(() =>
          readNormalizedRunReport({
            resultFile: fixture.resultFile,
            expectedRunId: "run-1",
          }),
        ).toThrow("not in the result manifest's run directory");
      },
    );

    test.skipIf(!FILE_SYMLINKS)(
      "rejects a run marker symlinked in from another run directory",
      () => {
        const fixture = writeRun(runDir("own-marker"));
        const other = writeRun(runDir("other-marker"));
        unlinkSync(join(fixture.dir, "run.meta.json"));
        symlinkSync(
          join(other.dir, "run.meta.json"),
          join(fixture.dir, "run.meta.json"),
          "file",
        );

        expect(() =>
          readNormalizedRunReport({
            resultFile: fixture.resultFile,
            expectedRunId: "run-1",
          }),
        ).toThrow("not in the result manifest's run directory");
      },
    );

    test("accepts a run directory reached through a directory link", () => {
      // Relocating a whole run directory (a junction on Windows, a symlink
      // elsewhere) must not be confused with a foreign artifact: the marker,
      // manifest and events all resolve into the same real directory.
      const fixture = writeRun(runDir("relocated"));
      const aliasDir = join(fixture.dir, "..", "relocated-alias");
      try {
        symlinkSync(
          fixture.dir,
          aliasDir,
          process.platform === "win32" ? "junction" : "dir",
        );
      } catch {
        return; // Platform refuses directory links; nothing to assert.
      }

      const report = readNormalizedRunReport({
        resultFile: join(aliasDir, "result.json"),
        expectedRunId: "run-1",
      });
      expect(report.outcome.runId).toBe("run-1");
    });

    test("rejects a terminal event that disagrees with the manifest", () => {
      const dir = runDir();
      const outcome = makeOutcome();
      writeFileSync(
        join(dir, "run.meta.json"),
        JSON.stringify({ schemaVersion: 1, runId: "run-1", backend: "codex" }),
      );
      const eventsFile = join(dir, "events.jsonl");
      const resultFile = join(dir, "result.json");
      writeFileSync(
        eventsFile,
        [
          eventLine(1, "run.started", {}),
          eventLine(2, "run.finished", {
            status: "failure",
            conclusion: "failure",
            phase: "finalize",
            durationMs: 1,
          }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        resultFile,
        JSON.stringify({ ...outcome, artifacts: { resultFile, eventsFile } }),
      );

      expect(() =>
        readNormalizedRunReport({ resultFile, expectedRunId: "run-1" }),
      ).toThrow("does not match the result manifest");
    });

    test("rejects duplicate or missing run.finished events", () => {
      const outcome = makeOutcome();
      const start = eventLine(1, "run.started", {});
      const finish = eventLine(2, "run.finished", {
        status: outcome.status,
        conclusion: outcome.conclusion,
        phase: outcome.phase,
        durationMs: outcome.durationMs,
      });

      expect(() =>
        parseCommittedEvents(
          [start, finish, eventLine(3, "run.finished", {})].join("\n") + "\n",
          outcome,
        ),
      ).toThrow("more than one run.finished");

      expect(() =>
        parseCommittedEvents(
          [
            start,
            eventLine(2, "message", { role: "assistant", text: "x" }),
          ].join("\n") + "\n",
          outcome,
        ),
      ).toThrow("no run.finished");
    });

    test("rejects a sequence gap and a malformed adapter event", () => {
      const outcome = makeOutcome();
      const finish = eventLine(4, "run.finished", {
        status: outcome.status,
        conclusion: outcome.conclusion,
        phase: outcome.phase,
        durationMs: outcome.durationMs,
      });

      expect(() =>
        parseCommittedEvents(
          [eventLine(1, "run.started", {}), finish].join("\n") + "\n",
          outcome,
        ),
      ).toThrow("not contiguous");

      expect(() =>
        parseCommittedEvents(
          [
            eventLine(1, "run.started", {}),
            eventLine(2, "message", { role: "system", text: "x" }),
            eventLine(3, "run.finished", {
              status: outcome.status,
              conclusion: outcome.conclusion,
              phase: outcome.phase,
              durationMs: outcome.durationMs,
            }),
          ].join("\n") + "\n",
          outcome,
        ),
      ).toThrow("malformed message event");
    });

    test("rejects a successful run without an events artifact", () => {
      const fixture = writeRun(runDir(), { events: false });
      expect(() =>
        readNormalizedRunReport({
          resultFile: fixture.resultFile,
          expectedRunId: "run-1",
        }),
      ).toThrow("no events artifact");
    });

    test("reports a read failure without retaining the raw error", () => {
      const dir = runDir();
      const resultFile = join(dir, "result.json");
      writeFileSync(resultFile, JSON.stringify(makeOutcome()));

      try {
        readNormalizedRunReport({ resultFile, expectedRunId: "run-1" });
        throw new Error("expected a rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(NormalizedReportError);
        expect((error as NormalizedReportError).cause).toBeUndefined();
      }
    });
  });

  describe("partial reader", () => {
    test("tolerates a crashed run without a terminal event", () => {
      const dir = runDir();
      const outcome = makeOutcome({ status: "failure", conclusion: "failure" });
      writeFileSync(
        join(dir, "run.meta.json"),
        JSON.stringify({ schemaVersion: 1, runId: "run-1", backend: "codex" }),
      );
      const eventsFile = join(dir, "events.jsonl");
      const resultFile = join(dir, "result.json");
      writeFileSync(
        eventsFile,
        [
          eventLine(1, "run.started", {}),
          eventLine(2, "message", { role: "assistant", text: "partial" }),
          '{"schemaVersion":1,"runId":"run-1","seq":3',
        ].join("\n"),
      );
      writeFileSync(
        resultFile,
        JSON.stringify({ ...outcome, artifacts: { resultFile, eventsFile } }),
      );

      const report = readPartialNormalizedRunReport({
        resultFile,
        expectedRunId: "run-1",
      });
      expect(report.events).toHaveLength(1);
      expect(report.warnings.join(" ")).toContain("truncated");

      // The committed reader rejects the same artifacts.
      expect(() =>
        readNormalizedRunReport({ resultFile, expectedRunId: "run-1" }),
      ).toThrow(NormalizedReportError);
    });

    test("still verifies the run marker", () => {
      const fixture = writeRun(runDir(), {
        marker: { schemaVersion: 1, runId: "run-other", backend: "codex" },
      });
      expect(() =>
        readPartialNormalizedRunReport({
          resultFile: fixture.resultFile,
          expectedRunId: "run-1",
        }),
      ).toThrow("different run or backend");
    });

    test("formats a bare manifest with tolerant detail events", () => {
      const markdown = formatPartialManifestContent(
        JSON.stringify(makeOutcome()),
        { eventsContent: "not json\n" },
      );
      expect(markdown).toContain("## Codex Report");
      expect(markdown).toContain("truncated");
    });
  });

  describe("legacy dispatch", () => {
    test("requires the manifest path and routes a committed manifest to the normalized reader", () => {
      const fixture = writeRun(runDir());
      const content = JSON.stringify(fixture.outcome);

      expect(() => formatExecutionContent(content)).toThrow(
        "needs its absolute result.json path",
      );

      const markdown = formatExecutionContent(content, {
        resultFile: fixture.resultFile,
      });
      expect(markdown).toContain("## Codex Report");
      expect(markdown).toContain("**Status:** ✅ Success");
      expect(markdown).not.toContain("Claude Code Report");
      expect(markdown).not.toContain("System Initialization");
    });

    test("keeps the legacy Turn[] renderer for arrays", () => {
      const markdown = formatExecutionContent(
        JSON.stringify([
          {
            type: "assistant",
            message: { content: [{ type: "text", text: "legacy text" }] },
          },
        ]),
      );
      expect(markdown).toContain("## Claude Code Report");
      expect(markdown).toContain("legacy text");
    });

    test("rejects an unrecognized artifact shape", () => {
      expect(() =>
        formatExecutionContent(JSON.stringify({ hello: 1 })),
      ).toThrow("Unrecognized execution artifact");
    });
  });
});
