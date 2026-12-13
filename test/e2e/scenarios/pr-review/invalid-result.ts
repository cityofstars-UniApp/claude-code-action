import { scenario as base } from "./one-finding";
import { defineLocalScenario } from "../../scenario";

export const scenario = defineLocalScenario({
  ...base,
  case: "invalid-result",
  expect: {
    runStatus: "failed",
    toolFailureCount: 0,
    publicationStatus: "skipped",
    reviewCount: 0,
    failureCode: "RESULT_INVALID_ITEM",
    nodeStatuses: {
      router: "succeeded",
      "review-correctness": "failed",
    },
  },
});
