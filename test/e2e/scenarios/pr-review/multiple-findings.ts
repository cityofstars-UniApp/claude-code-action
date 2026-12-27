import { defineLocalScenario } from "../../scenario";
import { scenario as base } from "./one-finding";

export const scenario = defineLocalScenario({
  ...base,
  case: "multiple-findings",
  reviewPrompts: { initial: "multiple-findings", judge: "multiple-findings" },
});
