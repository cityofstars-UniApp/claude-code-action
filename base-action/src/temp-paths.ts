import { tmpdir } from "node:os";

type TempEnvironment = Readonly<Record<string, string | undefined>>;

export function actionTempRoot(env: TempEnvironment = process.env): string {
  return env.RUNNER_TEMP?.trim() || tmpdir();
}
