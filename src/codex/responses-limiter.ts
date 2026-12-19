export const RESPONSES_POLICY = Object.freeze({
  concurrency: 3,
  burst: 2,
  refillMs: 1_000,
  spacingMs: 250,
  queueCapacity: 32,
  queueWaitMs: 60_000,
  maxAttempts: 3,
  rateLimitBaseMs: 5_000,
  rateLimitCapMs: 30_000,
  transientBaseMs: 1_000,
  transientCapMs: 8_000,
  retryBudgetMs: 60_000,
});

export type ResponsesPolicy = { [K in keyof typeof RESPONSES_POLICY]: number };

export interface GatewayClock {
  now(): number;
  wallNow(): number;
  schedule(delay: number, callback: () => void): () => void;
}

export const gatewayClock: GatewayClock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  schedule(delay, callback) {
    const timer = setTimeout(callback, Math.ceil(delay));
    return () => clearTimeout(timer);
  },
};

export function gatewayCounts() {
  return {
    logicalRequests: 0,
    upstreamAttempts: 0,
    retries: 0,
    rateLimited: 0,
    upstream5xx: 0,
    networkFailures: 0,
    queued: 0,
    throttled: 0,
    queueFull: 0,
    queueTimeout: 0,
    cancelled: 0,
    bodyBudgetRejected: 0,
    peakConcurrency: 0,
    peakQueueDepth: 0,
    longestQueueWaitMs: 0,
  };
}

export type GatewayCounts = ReturnType<typeof gatewayCounts>;
type QueueOutcome = "queue_full" | "queue_timeout" | "cancelled" | "exhausted";
type Admission = (
  | { outcome: "admitted"; release: () => void }
  | { outcome: QueueOutcome }
) & { queueWaitMs: number; cooldownWaitMs: number };

interface Waiter {
  started: number;
  cooldownWaitMs: number;
  cooldownBudgetMs: number;
  signal: AbortSignal;
  finish(
    result:
      | { outcome: "admitted"; release: () => void }
      | { outcome: QueueOutcome },
  ): void;
}

export class ResponsesBucket {
  readonly #queue = new Set<Waiter>();
  #timer?: () => void;
  #active = 0;
  #tokens: number;
  #refilledAt: number;
  #lastStart = -Infinity;
  #cooldownUntil = -Infinity;
  #cooldownSince = -Infinity;

  constructor(
    private readonly policy: ResponsesPolicy,
    private readonly clock: GatewayClock,
    private readonly counts: GatewayCounts,
    private readonly onActiveChange: (change: number) => void,
    private readonly onQueueChange: (change: number) => void,
  ) {
    this.#tokens = policy.burst;
    this.#refilledAt = clock.now();
  }

  coolDown(delay: number): void {
    const now = this.clock.now();
    if (now >= this.#cooldownUntil) {
      // Account for the previous interval before replacing it.
      for (const waiter of this.#queue) {
        waiter.cooldownWaitMs += this.#currentCooldownWait(waiter, now);
      }
      this.#cooldownSince = now;
    }
    this.#cooldownUntil = Math.max(this.#cooldownUntil, now + delay);
  }

  wouldRejectBeforeReading(): boolean {
    if (this.#queue.size < this.policy.queueCapacity) return false;
    this.#pump();
    const now = this.clock.now();
    return (
      this.#queue.size >= this.policy.queueCapacity &&
      (this.#queue.size !== 0 || this.#readyAt(now) > now)
    );
  }

  acquire(
    signal: AbortSignal,
    cooldownBudgetMs = Infinity,
  ): Promise<Admission> {
    const started = this.clock.now();
    if (signal.aborted) {
      return Promise.resolve({
        outcome: "cancelled",
        queueWaitMs: 0,
        cooldownWaitMs: 0,
      });
    }
    this.#pump();
    const now = this.clock.now();
    if (this.#queue.size === 0 && this.#readyAt(now) <= now) {
      return Promise.resolve({
        outcome: "admitted",
        release: this.#start(now, signal),
        queueWaitMs: 0,
        cooldownWaitMs: 0,
      });
    }
    if (this.#queue.size >= this.policy.queueCapacity) {
      this.counts.queueFull++;
      return Promise.resolve({
        outcome: "queue_full",
        queueWaitMs: 0,
        cooldownWaitMs: 0,
      });
    }
    this.counts.queued++;
    this.counts.throttled++;
    return new Promise((resolve) => {
      const abort = () => {
        waiter.finish({ outcome: "cancelled" });
        this.#pump();
      };
      const waiter: Waiter = {
        started,
        cooldownWaitMs: 0,
        cooldownBudgetMs,
        signal,
        finish: (result) => {
          this.#queue.delete(waiter);
          this.onQueueChange(-1);
          signal.removeEventListener("abort", abort);
          const now = this.clock.now();
          const queueWaitMs = Math.ceil(now - started);
          this.counts.longestQueueWaitMs = Math.max(
            this.counts.longestQueueWaitMs,
            queueWaitMs,
          );
          resolve({
            ...result,
            queueWaitMs,
            cooldownWaitMs: Math.ceil(
              waiter.cooldownWaitMs + this.#currentCooldownWait(waiter, now),
            ),
          });
        },
      };
      this.#queue.add(waiter);
      this.onQueueChange(1);
      this.counts.peakQueueDepth = Math.max(
        this.counts.peakQueueDepth,
        this.#queue.size,
      );
      signal.addEventListener("abort", abort, { once: true });
      this.#pump();
    });
  }

  #currentCooldownWait(waiter: Waiter, now: number): number {
    return Math.max(
      0,
      Math.min(now, this.#cooldownUntil) -
        Math.max(waiter.started, this.#cooldownSince),
    );
  }

  #readyAt(now: number): number {
    if (this.#active >= this.policy.concurrency) return Infinity;
    this.#tokens = Math.min(
      this.policy.burst,
      this.#tokens + (now - this.#refilledAt) / this.policy.refillMs,
    );
    this.#refilledAt = now;
    return Math.max(
      now + Math.max(0, 1 - this.#tokens) * this.policy.refillMs,
      this.#lastStart + this.policy.spacingMs,
      this.#cooldownUntil,
    );
  }

  #start(now: number, signal: AbortSignal): () => void {
    this.#tokens -= 1;
    this.#lastStart = now;
    this.#active++;
    this.onActiveChange(1);
    this.counts.peakConcurrency = Math.max(
      this.counts.peakConcurrency,
      this.#active,
    );
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal.removeEventListener("abort", release);
      this.#active--;
      this.onActiveChange(-1);
      this.#pump();
    };
    signal.addEventListener("abort", release, { once: true });
    return release;
  }

  #pump(): void {
    this.#timer?.();
    this.#timer = undefined;
    const now = this.clock.now();
    let wakeAt = Infinity;
    for (const waiter of this.#queue) {
      const expiry = waiter.started + this.policy.queueWaitMs;
      const remaining =
        waiter.cooldownBudgetMs -
        waiter.cooldownWaitMs -
        this.#currentCooldownWait(waiter, now);
      if (waiter.signal.aborted) {
        waiter.finish({ outcome: "cancelled" });
      } else if (now >= expiry) {
        this.counts.queueTimeout++;
        waiter.finish({ outcome: "queue_timeout" });
      } else if (
        remaining < 0 ||
        (remaining === 0 && now < this.#cooldownUntil)
      ) {
        waiter.finish({ outcome: "exhausted" });
      } else {
        wakeAt = Math.min(wakeAt, expiry);
        if (
          now < this.#cooldownUntil &&
          now + remaining < this.#cooldownUntil
        ) {
          wakeAt = Math.min(wakeAt, now + remaining);
        }
      }
    }
    for (const waiter of this.#queue) {
      const ready = this.#readyAt(now);
      if (ready > now) {
        wakeAt = Math.min(wakeAt, ready);
        break;
      }
      waiter.finish({
        outcome: "admitted",
        release: this.#start(now, waiter.signal),
      });
    }
    if (this.#queue.size > 0 && Number.isFinite(wakeAt)) {
      this.#timer = this.clock.schedule(wakeAt - now, () => this.#pump());
    }
  }
}

export function waitForRetry(
  clock: GatewayClock,
  delay: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (delay === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const abort = () => {
      cancel();
      reject(signal.reason);
    };
    const cancel = clock.schedule(delay, () => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function retryAfterMs(
  value: string | null,
  now: number,
): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  // Require an HTTP-date shape before using Date.parse's permissive parser.
  if (
    !/^(?:[A-Za-z]+, \d{2}[ -][A-Za-z]{3}[ -]\d{2,4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(
      value,
    )
  )
    return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && time >= now ? time - now : undefined;
}
