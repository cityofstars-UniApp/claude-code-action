import { mockPullRequestOpenedContext } from "../../../mockContext";
import { defineLocalScenario } from "../../scenario";

const diff = [
  "diff --git a/src/first-value.ts b/src/first-value.ts",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/src/first-value.ts",
  "@@ -0,0 +1,3 @@",
  "+export function firstValue(values: readonly number[]): number {",
  "+  return values[1]!;",
  "+}",
  "",
].join("\n");

export const scenario = defineLocalScenario({
  flow: "pr-review",
  case: "one-finding",
  context: structuredClone(mockPullRequestOpenedContext),
  headFiles: [
    {
      path: "src/first-value.ts",
      content:
        "export function firstValue(values: readonly number[]): number {\n  return values[1]!;\n}\n",
    },
  ],
  baseFiles: [],
  diff,
  reviewFiles: [
    {
      path: "src/first-value.ts",
      status: "added",
      patch:
        "+export function firstValue(values: readonly number[]): number {\n+  return values[1]!;\n+}",
      lineRanges: [{ start: 1, end: 3 }],
    },
  ],
  expect: {
    runStatus: "succeeded",
    publicationStatus: "published",
    reviewCount: 1,
  },
});
