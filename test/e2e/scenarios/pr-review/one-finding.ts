import { createLocalPullRequestOpenedContext } from "../../pr-context";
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

const context = createLocalPullRequestOpenedContext();

export const scenario = defineLocalScenario({
  flow: "pr-review",
  case: "one-finding",
  context,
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
    toolFailureCount: 0,
    publicationStatus: "published",
    reviewCount: 1,
    nodeStatuses: {
      router: "succeeded",
      "review-correctness": "succeeded",
      "review-tests": "succeeded",
      "review-compatibility": "skipped",
      "normalize-candidates": "succeeded",
      judge: "succeeded",
      "compile-review-report": "succeeded",
      "publish-review": "succeeded",
    },
    parallelism: {
      minimumMaxParallelNodes: 2,
      overlappingNodeIds: [["review-correctness", "review-tests"]],
      startsAfter: {
        "normalize-candidates": ["review-correctness", "review-tests"],
      },
    },
  },
});
