import { defineLocalScenario } from "../../scenario";
import { scenario as base } from "./resume";

export const scenario = defineLocalScenario({
  ...base,
  case: "issue-181",
  reviewPrompts: { initial: "resume", resume: "finding-only" },
});
