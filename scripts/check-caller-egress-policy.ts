import { YAML } from "bun";

const policyPath = ".github/egress-firewall.yaml";
const hostname =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isEnforcePolicy(policy: unknown): boolean {
  if (typeof policy !== "object" || policy === null || Array.isArray(policy))
    return false;
  const { mode, allow } = policy as { mode?: unknown; allow?: unknown };
  return (
    mode === "enforce" &&
    Array.isArray(allow) &&
    allow.length > 0 &&
    allow.every(
      (host: unknown) => typeof host === "string" && hostname.test(host),
    )
  );
}

if (import.meta.main) {
  const sha = process.env.GITHUB_SHA ?? "";
  const workspace = process.env.GITHUB_WORKSPACE;
  const tree =
    workspace && /^[a-f0-9]{40}$/i.test(sha)
      ? Bun.spawnSync([
          "git",
          "-C",
          workspace,
          "ls-tree",
          sha,
          "--",
          policyPath,
        ])
      : undefined;
  const result =
    workspace &&
    tree?.success &&
    /^100(?:644|755) blob /.test(tree.stdout.toString())
      ? Bun.spawnSync(["git", "-C", workspace, "show", `${sha}:${policyPath}`])
      : undefined;
  try {
    if (
      result?.success &&
      isEnforcePolicy(YAML.parse(result.stdout.toString()))
    )
      process.exit(0);
  } catch {
    // A malformed policy has the same effect as a missing policy.
  }
  console.error(
    `::error::The caller workflow commit must include ${policyPath} in enforce mode with an exact-host allow list.`,
  );
  process.exit(1);
}
