export const MAX_RESPONSES_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_BUFFERED_RESPONSES_BYTES = 64 * 1024 * 1024;

export class ResponsesBodyError extends Error {
  constructor(
    readonly status: 413 | 503,
    message: string,
  ) {
    super(message);
  }
}

/** Charges allocated payload storage until forwarding and retries have settled. */
export class ResponsesBodyBudget {
  #allocated = 0;

  constructor(private readonly limit: number) {}

  async read(request: Request, signal: AbortSignal) {
    signal.throwIfAborted();
    const reader = request.body?.getReader();
    let buffer = Buffer.alloc(0);
    let size = 0;
    const release = () => {
      this.#allocated -= buffer.byteLength;
      buffer = Buffer.alloc(0);
    };
    const allocate = (capacity: number) => {
      if (capacity > this.limit - this.#allocated) {
        throw new ResponsesBodyError(
          503,
          "Responses gateway request buffer is full",
        );
      }
      const next = Buffer.allocUnsafeSlow(capacity);
      this.#allocated += capacity;
      buffer.copy(next, 0, 0, size);
      release();
      buffer = next;
    };
    const cancel = () => {
      void reader?.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const declared = request.headers.get("content-length");
      if (declared !== null && /^\d+$/.test(declared)) {
        const bytes = Number(declared);
        if (bytes > MAX_RESPONSES_BODY_BYTES) {
          throw new ResponsesBodyError(413, "Responses request is too large");
        }
        if (bytes > 0) allocate(bytes);
      }
      while (reader) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        const needed = size + value.byteLength;
        if (needed > MAX_RESPONSES_BODY_BYTES) {
          throw new ResponsesBodyError(413, "Responses request is too large");
        }
        if (needed > buffer.byteLength) {
          allocate(
            Math.min(
              MAX_RESPONSES_BODY_BYTES,
              Math.max(needed, 1024, 2 * buffer.byteLength),
            ),
          );
        }
        buffer.set(value, size);
        size = needed;
      }
      return { bytes: buffer.subarray(0, size), release };
    } catch (error) {
      cancel();
      release();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      reader?.releaseLock();
    }
  }
}
