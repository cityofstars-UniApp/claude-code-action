import { chmod, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export async function makeTreeRemovable(path: string): Promise<void> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (info.isDirectory()) {
    for (const entry of await readdir(path)) {
      await makeTreeRemovable(join(path, entry));
    }
    await chmod(path, 0o700);
    return;
  }
  await chmod(path, 0o600);
}
