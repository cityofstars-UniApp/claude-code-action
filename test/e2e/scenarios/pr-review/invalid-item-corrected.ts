import { defineLocalScenario } from "../../scenario";
import { scenario as base } from "./one-finding";

export const scenario = defineLocalScenario({
  ...base,
  case: "invalid-item-corrected",
  reviewPrompts: { initial: "invalid-item-corrected" },
  expect: { ...base.expect, toolFailureCount: 1 },
});
