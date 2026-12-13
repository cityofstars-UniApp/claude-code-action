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
    publicationStatus: "skipped",
    reviewCount: 0,
  },
});
