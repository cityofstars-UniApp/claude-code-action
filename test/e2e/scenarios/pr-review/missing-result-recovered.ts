import { defineLocalScenario } from "../../scenario";
import { scenario as base } from "./one-finding";
import { scenario as correction } from "./resume";

export const scenario = defineLocalScenario({
  ...base,
  case: "missing-result-recovered",
  reviewPrompts: { initial: "resume", resume: "one-finding" },
  expect: { ...base.expect, resume: correction.expect.resume! },
});
