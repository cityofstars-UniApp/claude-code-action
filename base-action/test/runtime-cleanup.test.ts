import { describe, expect, test } from "bun:test";
import { createCleanupRegistry, settleWithin } from "../src/runtime/cleanup";

const settings = { critical: true, timeoutMs: 20 };

describe("cleanup registry", () => {
  test("drains once in reverse registration order", async () => {
    const order: number[] = [];
    const registry = createCleanupRegistry();
    registry.register(() => {
      order.push(1);
    }, settings);
    registry.register(() => {
      order.push(2);
    }, settings);
    const first = registry.drain();
    expect(registry.drain()).toBe(first);
    expect(await first).toEqual([]);
    expect(order).toEqual([2, 1]);
  });

  test("bounds the total drain and still attempts older releases", async () => {
    const registry = createCleanupRegistry({ timeoutMs: 20 });
    let olderReleased = false;
    registry.register(() => {
      olderReleased = true;
    }, settings);
    registry.register(() => new Promise(() => {}), settings);
    const started = performance.now();
    const errors = await registry.drain();
    expect(performance.now() - started).toBeLessThan(300);
    expect(olderReleased).toBe(true);
    expect(errors).toEqual([
      {
        code: "CLEANUP_ERROR",
        message: "Resource cleanup timed out",
        critical: true,
      },
    ]);
  });

  test("records safe criticality and continues after a synchronous throw", async () => {
    const registry = createCleanupRegistry();
    registry.register(
      () => {
        throw new Error("sk-secret");
      },
      { critical: false, timeoutMs: 20 },
    );
    expect(await registry.drain()).toEqual([
      {
        code: "CLEANUP_ERROR",
        message: "Resource cleanup failed",
        critical: false,
      },
    ]);
  });

  test("late registrations release immediately and report through the host observer", async () => {
    const observed: unknown[] = [];
    const registry = createCleanupRegistry({
      timeoutMs: 10,
      onLateError: async (error) => {
        observed.push(error);
        throw new Error("observer");
      },
    });
    await registry.drain();
    let released = false;
    registry.register(() => {
      released = true;
    }, settings);
    registry.register(async () => {
      throw new Error("secret");
    }, settings);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(released).toBe(true);
    expect(observed).toEqual([
      {
        code: "CLEANUP_ERROR",
        message: "Resource cleanup failed",
        critical: true,
      },
    ]);
  });

  test("invalid cleanup metadata still retains its release", async () => {
    const registry = createCleanupRegistry();
    let released = false;
    expect(() =>
      registry.register(
        () => {
          released = true;
        },
        { critical: true, timeoutMs: NaN },
      ),
    ).toThrow("Invalid cleanup registration");
    await registry.drain();
    expect(released).toBe(true);
  });

  test("joins a late registration during drain and bounds it by the remaining deadline", async () => {
    const registry = createCleanupRegistry({ timeoutMs: 30 });
    registry.register(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      registry.register(() => new Promise(() => {}), {
        critical: true,
        timeoutMs: 1000,
      });
    }, settings);
    const started = performance.now();
    const errors = await registry.drain();
    expect(performance.now() - started).toBeLessThan(300);
    expect(errors).toEqual([
      {
        code: "CLEANUP_ERROR",
        message: "Resource cleanup timed out",
        critical: true,
      },
    ]);
    expect(await registry.drain()).toEqual(errors);
  });

  test("observes a rejection arriving after a bounded wait", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise((_, fail) => {
      reject = fail;
    });
    expect(await settleWithin(pending, 1)).toBe(false);
    reject(new Error("late"));
    await Promise.resolve();
  });
});
