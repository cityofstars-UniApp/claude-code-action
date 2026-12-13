import { scenario as base } from "./one-finding";
import { defineLocalScenario } from "../../scenario";

export const scenario = defineLocalScenario({
  ...base,
  case: "invalid-result",
  expect: {
    runStatus: "failed",
    publicationStatus: "skipped",
    reviewCount: 0,
  },
});
