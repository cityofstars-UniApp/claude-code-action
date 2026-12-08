import { posix } from "node:path";

export const CONTEXT_MOUNT_SCOPE = "context" as const;
export const CONTEXT_MOUNT_TARGET = posix.join("/agent", "context");
