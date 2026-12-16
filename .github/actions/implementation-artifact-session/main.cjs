const { appendFileSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const {
  ACTIONS_RUNTIME_TOKEN,
  ACTIONS_RUNTIME_URL,
  ACTIONS_RESULTS_URL,
  GITHUB_OUTPUT,
  GITHUB_STATE,
  RUNNER_TEMP,
} = process.env;
if (
  !ACTIONS_RUNTIME_TOKEN ||
  !ACTIONS_RUNTIME_URL ||
  !ACTIONS_RESULTS_URL ||
  !GITHUB_OUTPUT ||
  !GITHUB_STATE ||
  !RUNNER_TEMP
) {
  throw new Error("The runner artifact session is unavailable.");
}
const root = mkdtempSync(join(RUNNER_TEMP, "implementation-artifact-"));
const path = join(root, "session.json");
writeFileSync(
  path,
  JSON.stringify({
    ACTIONS_RUNTIME_TOKEN,
    ACTIONS_RUNTIME_URL,
    ACTIONS_RESULTS_URL,
  }),
  { flag: "wx", mode: 0o600 },
);
appendFileSync(GITHUB_STATE, `artifact_session=${path}\n`);
appendFileSync(GITHUB_OUTPUT, `path=${path}\n`);
