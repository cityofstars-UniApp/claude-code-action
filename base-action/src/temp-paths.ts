import { tmpdir } from "node:os";
import { join } from "node:path";

type TempEnvironment = Readonly<Record<string, string | undefined>>;

export function actionTempRoot(env: TempEnvironment = process.env): string {
  return env.RUNNER_TEMP?.trim() || tmpdir();
}

export function legacyInlinePromptPath(env?: TempEnvironment): string {
  return join(actionTempRoot(env), "claude-action", "prompt.txt");
}
