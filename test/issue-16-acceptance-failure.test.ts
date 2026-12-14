import { expect, test } from "bun:test";

test("intentional issue 16 hosted failure fixture", () => {
  expect(1).toBe(2);
});
