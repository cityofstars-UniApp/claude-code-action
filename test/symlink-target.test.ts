import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSafeSymlinkTarget } from "../src/github/operations/symlink-target";

const root = join(tmpdir(), "symlink-target-test-root");
const nested = join(root, "nested");

test("accepts root-equal and strict in-root symlink targets", () => {
  expect(resolveSafeSymlinkTarget(root, join(root, "root-link"), ".")).toBe(
    root,
  );
  expect(
    resolveSafeSymlinkTarget(root, join(nested, "sibling-link"), "sibling"),
  ).toBe(join(nested, "sibling"));
  expect(
    resolveSafeSymlinkTarget(root, join(nested, "parent-link"), "../sibling"),
  ).toBe(join(root, "sibling"));
});

test("accepts an in-root target without requiring it to exist", () => {
  expect(
    resolveSafeSymlinkTarget(
      root,
      join(root, "dangling-link"),
      "missing-target",
    ),
  ).toBe(join(root, "missing-target"));
});

test("rejects escaping, absolute, empty, and NUL-containing targets", () => {
  for (const target of [
    "../../outside",
    join(root, "absolute-target"),
    "",
    "in-root\0suffix",
  ]) {
    expect(resolveSafeSymlinkTarget(root, join(nested, "link"), target)).toBe(
      undefined,
    );
  }
});
