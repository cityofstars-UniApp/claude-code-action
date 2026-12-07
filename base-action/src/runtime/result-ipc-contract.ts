import { posix } from "node:path";

export const RESULT_IPC_SCOPE = "ipc" as const;
export const RESULT_IPC_DIRECTORY_NAME = RESULT_IPC_SCOPE;
export const RESULT_IPC_MOUNT_TARGET = "/agent/ipc";
export const RESULT_SOCKET_NAME = "result.sock";
export const RESULT_SOCKET_TARGET = posix.join(
  RESULT_IPC_MOUNT_TARGET,
  RESULT_SOCKET_NAME,
);
