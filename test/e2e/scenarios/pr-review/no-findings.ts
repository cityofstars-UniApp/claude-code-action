import { createLocalPullRequestOpenedContext } from "../../pr-context";
import { defineLocalScenario } from "../../scenario";

const diff = [
  "diff --git a/src/first-value.ts b/src/first-value.ts",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/src/first-value.ts",
  "@@ -0,0 +1,6 @@",
  "+export function firstValue(values: readonly number[]): number | undefined {",
  "+  if (values.length === 0) return undefined;",
  "+  return values[0];",
  "+}",
  "",
].join("\n");

export const scenario = defineLocalScenario({
  flow: "pr-review",
  case: "no-findings",
  context: createLocalPullRequestOpenedContext(),
  headFiles: [
    {
      path: "src/first-value.ts",
      content:
        "export function firstValue(values: readonly number[]): number | undefined {\n  if (values.length === 0) return undefined;\n  return values[0];\n}\n",
    },
  ],
  baseFiles: [],
  diff,
  reviewFiles: [
    {
      path: "src/first-value.ts",
      status: "added",
      patch:
        "+export function firstValue(values: readonly number[]): number | undefined {\n+  if (values.length === 0) return undefined;\n+  return values[0];\n+}",
      lineRanges: [{ start: 1, end: 4 }],
    },
  ],
  expect: {
    runStatus: "succeeded",
    toolFailureCount: 0,
    publicationStatus: "published",
    reviewCount: 1,
    nodeStatuses: {
      router: "succeeded",
      "review-correctness": "succeeded",
      "review-tests": "skipped",
      "review-compatibility": "skipped",
      "normalize-candidates": "succeeded",
      judge: "succeeded",
      "compile-review-report": "succeeded",
      "publish-review": "succeeded",
    },
  },
});
