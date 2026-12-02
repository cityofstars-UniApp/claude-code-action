import { describe, expect, test } from "bun:test";

import { BACKEND_CANDIDATES } from "../src/backends/registry";
import {
  INSTALL_ARGS,
  SDK_PINS,
  UsageError,
  selectBackend,
  verifySdkPins,
} from "../scripts/prepare-sdk";

describe("prepare-sdk unified preparation", () => {
  test("covers all three registry backends with their pinned SDKs", () => {
    expect(SDK_PINS.map((pin) => pin.backend)).toEqual([
      "claude",
      "codex",
      "codebuddy",
    ]);

    for (const pin of SDK_PINS) {
      expect(pin.sdkPackage).toBe(BACKEND_CANDIDATES[pin.backend].sdkPackage);
      expect(pin.sdkVersion).toBe(BACKEND_CANDIDATES[pin.backend].sdkVersion);
    }
  });

  test("verifies every pin against the single base-action manifest and lockfile", () => {
    // This fails if the unified install loses a pin or a backend still depends
    // on its own runtime-sdks manifest.
    expect(() => verifySdkPins()).not.toThrow();
  });

  test("keeps the frozen lockfile, ignores lifecycle scripts and omits optional packages", () => {
    expect(INSTALL_ARGS).toEqual([
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--omit",
      "optional",
    ]);
  });

  test("accepts each backend argument for compatibility", () => {
    for (const backend of ["claude", "codex", "codebuddy"] as const) {
      expect(selectBackend([backend])).toBe(backend);
    }
    expect(selectBackend(["--help"])).toBe("help");
  });

  test("rejects a missing, unknown or extra backend argument", () => {
    expect(() => selectBackend([])).toThrow(UsageError);
    expect(() => selectBackend(["other"])).toThrow(UsageError);
    expect(() => selectBackend(["claude", "codex"])).toThrow(UsageError);
  });
});
