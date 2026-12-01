#!/usr/bin/env bun

import * as core from "@actions/core";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  getExecutionFilePath,
  setExecutionFileOutputIfPresent,
  writeExecutionFile,
} from "../src/execution-file";

describe("execution file output", () => {
  const originalRunnerTemp = process.env.RUNNER_TEMP;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    if (originalRunnerTemp === undefined) {
      delete process.env.RUNNER_TEMP;
    } else {
      process.env.RUNNER_TEMP = originalRunnerTemp;
    }
  });

  test("sets execution_file output when the default execution file exists", async () => {
    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    tempDir = await mkdtemp(join(tmpdir(), "claude-execution-file-"));
    process.env.RUNNER_TEMP = tempDir;
    const executionFile = join(tempDir, "claude-execution-output.json");
    await writeFile(executionFile, "[]");

    try {
      expect(getExecutionFilePath()).toBe(executionFile);
      expect(setExecutionFileOutputIfPresent()).toBe(executionFile);
      expect(setOutputSpy).toHaveBeenCalledWith(
        "execution_file",
        executionFile,
      );
    } finally {
      setOutputSpy.mockRestore();
    }
  });

  test("does not set execution_file output when the file is missing", async () => {
    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    tempDir = await mkdtemp(join(tmpdir(), "claude-execution-file-"));
    process.env.RUNNER_TEMP = tempDir;

    try {
      expect(setExecutionFileOutputIfPresent()).toBeUndefined();
      expect(setOutputSpy).not.toHaveBeenCalled();
    } finally {
      setOutputSpy.mockRestore();
    }
  });

  test("writes an empty message list as an empty JSON array", async () => {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    tempDir = await mkdtemp(join(tmpdir(), "claude-execution-file-"));
    process.env.RUNNER_TEMP = tempDir;
    const executionFile = join(tempDir, "claude-execution-output.json");

    try {
      await expect(writeExecutionFile([])).resolves.toBe(executionFile);
      await expect(readFile(executionFile, "utf-8")).resolves.toBe("[]");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("writes messages as an indented JSON array", async () => {
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    tempDir = await mkdtemp(join(tmpdir(), "claude-execution-file-"));
    process.env.RUNNER_TEMP = tempDir;
    const executionFile = join(tempDir, "claude-execution-output.json");
    const messages = [
      {
        type: "system",
        subtype: "init",
        session_id: "session-123",
        model: "claude-sonnet-4-6",
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
      },
    ];

    try {
      await expect(writeExecutionFile(messages)).resolves.toBe(executionFile);
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify(messages, null, 2),
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  test("reports nothing when RUNNER_TEMP is not set", async () => {
    delete process.env.RUNNER_TEMP;
    const warningSpy = spyOn(core, "warning").mockImplementation(() => {});
    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});

    try {
      expect(getExecutionFilePath()).toBeUndefined();
      await expect(writeExecutionFile([])).resolves.toBeUndefined();
      expect(warningSpy).toHaveBeenCalledWith(
        "Failed to write execution file: RUNNER_TEMP is not set",
      );
      expect(setExecutionFileOutputIfPresent()).toBeUndefined();
      expect(setOutputSpy).not.toHaveBeenCalled();
    } finally {
      warningSpy.mockRestore();
      setOutputSpy.mockRestore();
    }
  });

  test("warns and reports nothing when the execution file cannot be written", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "claude-execution-file-"));
    process.env.RUNNER_TEMP = tempDir;
    // A directory at the execution file's path makes the write fail.
    await mkdir(join(tempDir, "claude-execution-output.json"));
    const warningSpy = spyOn(core, "warning").mockImplementation(() => {});

    try {
      await expect(writeExecutionFile([])).resolves.toBeUndefined();
      expect(warningSpy).toHaveBeenCalledTimes(1);
      expect(String(warningSpy.mock.calls[0]?.[0])).toStartWith(
        "Failed to write execution file: ",
      );
    } finally {
      warningSpy.mockRestore();
    }
  });
});
