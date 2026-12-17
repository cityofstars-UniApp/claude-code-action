import { scenario as base } from "./one-finding";
import { defineLocalScenario } from "../../scenario";

export const scenario = defineLocalScenario({
  ...base,
  case: "resume",
  expect: {
    runStatus: "failed",
    toolFailureCount: 0,
    publicationStatus: "skipped",
    reviewCount: 0,
    failureCode: "RESULT_MISSING_RESULT",
    resume: {
      nodeId: "review-correctness",
      code: "RESULT_MISSING",
      promptId: "resume-result-missing",
    },
    nodeStatuses: {
      router: "succeeded",
      "review-correctness": "failed",
    },
  },
});
