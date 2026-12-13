import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(value, null, 2), { mode: 0o600 });
}

export async function writeJsonLines(
  path: string,
  values: readonly unknown[],
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(
    path,
    values.map((value) => JSON.stringify(value)).join("\n") +
      (values.length > 0 ? "\n" : ""),
    { mode: 0o600 },
  );
}
