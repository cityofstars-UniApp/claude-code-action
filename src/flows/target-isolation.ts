import { rm } from "node:fs/promises";
import { join } from "node:path";

export async function isolateTargetConfiguration(
  path: string | undefined,
): Promise<void> {
  if (!path) return;
  for (const name of [
    ".codex",
    ".claude",
    ".codebuddy",
    ".agents",
    ".mcp.json",
  ]) {
    await rm(join(path, name), { recursive: true, force: true });
  }
}
