import { defineLocalScenario } from "../../scenario";
import { scenario as base } from "./one-finding";
import { scenario as correction } from "./resume";

export const scenario = defineLocalScenario({
  ...base,
  case: "finding-only-recovered",
  reviewPrompts: { initial: "finding-only", resume: "summary-only" },
  expect: { ...base.expect, resume: correction.expect.resume! },
});
