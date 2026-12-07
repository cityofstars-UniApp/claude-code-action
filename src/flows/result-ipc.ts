import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  RESULT_IPC_DIRECTORY_NAME,
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_NAME,
  RESULT_SOCKET_TARGET,
} from "../../base-action/src/runtime/result-ipc-contract";
import type { IsolatedCliMount } from "../../base-action/src/runtime/mount-plan";

export {
  RESULT_IPC_DIRECTORY_NAME,
  RESULT_IPC_MOUNT_TARGET,
  RESULT_IPC_SCOPE,
  RESULT_SOCKET_NAME,
  RESULT_SOCKET_TARGET,
} from "../../base-action/src/runtime/result-ipc-contract";

export interface ResultIpcLease {
  /** Host-owned directory outside every materialized repository scope. */
  readonly hostDirectory: string;
  readonly hostSocketPath: string;
  /** The only result IPC path exposed inside the sandbox. */
  readonly sandboxDirectory: string;
  readonly sandboxSocketPath: string;
  readonly mount: IsolatedCliMount;
  close(): Promise<void>;
}

async function assertRealDirectory(path: string): Promise<string> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Result IPC path must be a real directory");
  }
  const canonical = await realpath(path);
  if (canonical !== path) {
    throw new Error("Result IPC path must be canonical");
  }
  return canonical;
}

export async function createResultIpcLease(
  taskRoot: string,
): Promise<ResultIpcLease> {
  const canonicalTaskRoot = await assertRealDirectory(resolve(taskRoot));
  const hostDirectory = join(canonicalTaskRoot, RESULT_IPC_DIRECTORY_NAME);
  await mkdir(hostDirectory, { recursive: false, mode: 0o700 });
  const canonicalHostDirectory = await assertRealDirectory(hostDirectory);
  const hostSocketPath = join(canonicalHostDirectory, RESULT_SOCKET_NAME);
  const mount = Object.freeze({
    scope: RESULT_IPC_SCOPE,
    source: canonicalHostDirectory,
    target: RESULT_IPC_MOUNT_TARGET,
    readOnly: true,
  });
  let closing: Promise<void> | undefined;

  return Object.freeze({
    hostDirectory: canonicalHostDirectory,
    hostSocketPath,
    sandboxDirectory: RESULT_IPC_MOUNT_TARGET,
    sandboxSocketPath: RESULT_SOCKET_TARGET,
    mount,
    close(): Promise<void> {
      closing ??= rm(canonicalHostDirectory, {
        recursive: true,
        force: true,
      });
      return closing;
    },
  });
}
