import type { BackendCleanupOptions, CleanupError } from "../contracts";

export const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
export const DEFAULT_ABORT_GRACE_MS = 100;

export function boundedMilliseconds(value: number, allowZero = false): number {
  if (
    !Number.isSafeInteger(value) ||
    value < (allowZero ? 0 : 1) ||
    value > 2_147_483_647
  ) {
    throw new RangeError("Invalid host timeout");
  }
  return value;
}

/** Observes late rejections without waiting beyond the host's deadline. */
export async function settleWithin(
  operation: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CleanupRegistryOptions {
  readonly timeoutMs?: number;
  /** Late failures cannot change an already committed manifest. */
  readonly onLateError?: (error: CleanupError) => void | Promise<void>;
}

interface Entry {
  readonly cleanup: () => void | Promise<void>;
  readonly critical: boolean;
  readonly timeoutMs: number;
}

/** Independent overall deadline, LIFO order, and no reopening after drain. */
export function createCleanupRegistry(options: CleanupRegistryOptions = {}) {
  const timeoutMs = boundedMilliseconds(
    options.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS,
  );
  const entries: Entry[] = [];
  const errors: CleanupError[] = [];
  let closed = false;
  let drained = false;
  let deadline = 0;
  const pending = new Map<
    Promise<void>,
    { critical: boolean; reported: boolean }
  >();
  let draining: Promise<readonly CleanupError[]> | undefined;

  async function run(
    entry: Entry,
    budget: number,
  ): Promise<CleanupError | null> {
    let failed = false;
    // Invoke immediately even when the deadline has expired: a synchronous
    // release must not be skipped behind an earlier non-cooperative cleanup.
    let operation: Promise<void>;
    try {
      operation = Promise.resolve(entry.cleanup());
    } catch {
      operation = Promise.reject(new Error("Cleanup failed"));
    }
    const settled = await settleWithin(
      operation.catch(() => {
        failed = true;
      }),
      budget,
    );
    if (settled && !failed) return null;
    return {
      code: "CLEANUP_ERROR",
      message: settled
        ? "Resource cleanup failed"
        : "Resource cleanup timed out",
      critical: entry.critical,
    };
  }

  function register(
    cleanup: () => void | Promise<void>,
    settings: BackendCleanupOptions,
  ): void {
    // Register the release even for malformed adapter options, then report the
    // adapter error. This avoids losing a resource because its metadata is bad.
    const valid =
      typeof settings?.critical === "boolean" &&
      Number.isSafeInteger(settings?.timeoutMs) &&
      settings.timeoutMs > 0 &&
      settings.timeoutMs <= 2_147_483_647;
    const entry: Entry = {
      cleanup,
      critical: valid ? settings.critical : true,
      timeoutMs: valid ? Math.min(settings.timeoutMs, timeoutMs) : timeoutMs,
    };
    if (!closed) entries.push(entry);
    else {
      const afterDrain = drained;
      // Registrations during drain share its remaining total budget; those
      // arriving after drain get an independent bound and host notification.
      const budget = afterDrain
        ? entry.timeoutMs
        : Math.min(entry.timeoutMs, Math.max(0, deadline - performance.now()));
      const state = { critical: entry.critical, reported: false };
      const operation = run(entry, budget).then((error) => {
        if (!error || state.reported) return;
        errors.push(error);
        if (afterDrain) {
          try {
            void Promise.resolve(options.onLateError?.(error)).catch(() => {});
          } catch {
            // Observe synchronous throws and async rejections from the host.
          }
        }
      });
      pending.set(operation, state);
      void operation.then(() => pending.delete(operation));
    }
    if (!valid) throw new Error("Invalid cleanup registration");
  }

  function drain(): Promise<readonly CleanupError[]> {
    if (draining) return draining;
    closed = true;
    draining = (async () => {
      deadline = performance.now() + timeoutMs;
      for (const entry of entries.reverse()) {
        const error = await run(
          entry,
          Math.min(entry.timeoutMs, Math.max(0, deadline - performance.now())),
        );
        if (error) errors.push(error);
      }
      entries.length = 0;
      // A cleanup may acquire/register another resource while awaiting release.
      // Its bounded task was started immediately and must join this snapshot.
      while (pending.size && performance.now() < deadline) {
        await settleWithin(
          Promise.all([...pending.keys()]),
          Math.max(0, deadline - performance.now()),
        );
      }
      for (const state of pending.values()) {
        state.reported = true;
        errors.push({
          code: "CLEANUP_ERROR",
          message: "Resource cleanup timed out",
          critical: state.critical,
        });
      }
      drained = true;
      return [...errors];
    })();
    return draining;
  }

  return { register, drain };
}
