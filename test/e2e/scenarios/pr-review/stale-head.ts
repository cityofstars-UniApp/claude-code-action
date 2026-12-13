import { scenario as base } from "./one-finding";
import { defineLocalScenario } from "../../scenario";

const changedHead = "c".repeat(40);

export const scenario = defineLocalScenario({
  ...base,
  case: "stale-head",
  github: {
    headShaChange: {
      method: "pulls.listReviews",
      occurrence: 1,
      headSha: changedHead,
    },
  },
  expect: {
    runStatus: "succeeded",
    toolFailureCount: 0,
    publicationStatus: "skipped",
    reviewCount: 0,
    nodeStatuses: {
      router: "succeeded",
      "review-correctness": "succeeded",
      "review-tests": "succeeded",
      "normalize-candidates": "succeeded",
      judge: "succeeded",
      "compile-review-report": "succeeded",
      "publish-review": "succeeded",
    },
  },
});
