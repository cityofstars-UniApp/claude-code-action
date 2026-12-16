import { chmod, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function makeTreeRemovable(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path)) {
      await makeTreeRemovable(join(path, entry));
    }
    return;
  }
  if (info.isFile()) await chmod(path, 0o600);
}
