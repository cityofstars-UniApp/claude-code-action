import { readFileSync } from "node:fs";

export function linuxIsolationRequired(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    environment.GITHUB_ACTIONS === "true" ||
    environment.REQUIRE_LINUX_ISOLATION === "1"
  ) {
    return true;
  }
  if (
    environment.WSL_DISTRO_NAME !== undefined ||
    environment.WSL_INTEROP !== undefined
  ) {
    return true;
  }
  try {
    return readFileSync("/proc/version", "utf8")
      .toLowerCase()
      .includes("microsoft");
  } catch {
    return false;
  }
}
