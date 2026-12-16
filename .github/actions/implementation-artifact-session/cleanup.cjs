const { rmSync } = require("node:fs");
const { isAbsolute, relative, sep } = require("node:path");

const { RUNNER_TEMP, STATE_artifact_session } = process.env;
if (RUNNER_TEMP && STATE_artifact_session) {
  const path = relative(RUNNER_TEMP, STATE_artifact_session);
  const [folder, file, extra] = path.split(sep);
  if (
    !isAbsolute(path) &&
    /^implementation-artifact-[A-Za-z0-9]+$/.test(folder) &&
    file === "session.json" &&
    extra === undefined
  ) {
    rmSync(STATE_artifact_session, { force: true });
  }
}
