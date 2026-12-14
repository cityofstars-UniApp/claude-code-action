import { describe, expect, test } from "bun:test";

import {
  RepositorySettingsError,
  parseRepositorySettings,
} from "../src/flows/settings";

describe("repository workflow settings", () => {
  test("defaults maximum node parallelism to one", () => {
    expect(parseRepositorySettings({}).maxParallelNodes).toBe(1);
  });

  test("accepts the inclusive one through eight range", () => {
    for (const value of [1, 2, 8]) {
      expect(
        parseRepositorySettings({
          INPUT_MAX_PARALLEL_NODES: String(value),
        }).maxParallelNodes,
      ).toBe(value);
    }
  });

  test("rejects non-integer and out-of-range limits", () => {
    for (const value of ["0", "9", "1.5", "-1", "many"]) {
      expect(() =>
        parseRepositorySettings({ INPUT_MAX_PARALLEL_NODES: value }),
      ).toThrow(RepositorySettingsError);
    }
  });
});
