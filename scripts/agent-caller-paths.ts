export const actionRepository = "cityofstars-UniApp/claude-code-action";
export const flows = [
  "comment",
  "pr-review",
  "implement",
  "implement-pr",
] as const;
export type Flow = (typeof flows)[number];

export const callerFilename = (flow: Flow) => `agent-${flow}.yml`;
export const templatePath = (flow: Flow) =>
  `examples/flows/${callerFilename(flow)}`;
export const callerPath = (flow: Flow) =>
  `.github/workflows/${callerFilename(flow)}`;
export const sharedPath = (flow: Flow) => `.github/workflows/${flow}.yml`;
