import { defineLocalScenario } from "../../scenario";
import { scenario as base } from "./one-finding";
import { scenario as correction } from "./invalid-result";

export const scenario = defineLocalScenario({
  ...base,
  case: "duplicate-summary-recovered",
  reviewPrompts: { initial: "invalid-result", resume: "withdraw-and-find" },
  expect: { ...base.expect, resume: correction.expect.resume! },
});
