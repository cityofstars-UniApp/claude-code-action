import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

function isWithin(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
}

/**
 * Resolves a symlink target lexically under `root`. Empty, NUL-containing,
 * absolute, and escaping targets return undefined. Targets equal to the root
 * are accepted. This intentionally does not call realpath so safe dangling and
 * chained symlinks retain their existing behavior.
 */
export function resolveSafeSymlinkTarget(
  root: string,
  linkPath: string,
  target: string,
): string | undefined {
  if (!target || target.includes("\0") || isAbsolute(target)) {
    return undefined;
  }
  const resolved = resolve(dirname(linkPath), target);
  return isWithin(root, resolved) ? resolved : undefined;
}
