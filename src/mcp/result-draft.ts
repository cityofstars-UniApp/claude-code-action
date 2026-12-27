import {
  ResultServiceError,
  type ResultContract,
  type ValidationResult,
} from "./result-contracts";
import { SUBMIT_RESULT_TOOL_NAME } from "./result-broker";

export interface ResultDraftLimits {
  readonly maxRequestIdChars: number;
  readonly maxResultIdChars: number;
  readonly maxRequests: number;
  readonly maxItemBytes: number;
  readonly maxTotalBytes: number;
  readonly maxItems: number;
}

export const DEFAULT_RESULT_DRAFT_LIMITS: ResultDraftLimits = Object.freeze({
  maxRequestIdChars: 128,
  maxResultIdChars: 64,
  maxRequests: 1_000,
  maxItemBytes: 64 * 1024,
  maxTotalBytes: 512 * 1024,
  maxItems: 256,
});

export interface ResultDraftOptions<
  TItem,
  TResult,
  TItemContext,
  TResultContext,
> {
  readonly contract: ResultContract<
    TItem,
    TResult,
    TItemContext,
    TResultContext
  >;
  readonly limits?: Partial<ResultDraftLimits>;
  readonly itemContext: TItemContext;
  readonly resultContext: TResultContext;
  /** Host-provided for deterministic tests. Must remain unique per draft. */
  readonly resultIdFactory?: (sequence: number) => string;
}

export interface SubmitResultInput {
  readonly requestId: unknown;
  readonly item: unknown;
}

export interface UpdateResultInput {
  readonly requestId: unknown;
  readonly resultId: unknown;
  readonly operation: unknown;
  readonly item?: unknown;
}

export interface SubmitResultReceipt {
  readonly operation: "submit";
  readonly requestId: string;
  readonly resultId: string;
  readonly state: "accepted";
  readonly revision: number;
}

export interface UpdateResultReceipt {
  readonly operation: "update";
  readonly requestId: string;
  readonly resultId: string;
  readonly state: "replaced" | "withdrawn";
  readonly revision: number;
}

export type ResultOperationReceipt = SubmitResultReceipt | UpdateResultReceipt;

export interface ResultDraftEntry<TItem> {
  readonly resultId: string;
  readonly revision: number;
  readonly item: TItem;
}

export interface FinalizedResult<TItem, TResult> {
  readonly contractId: string;
  readonly entries: readonly ResultDraftEntry<TItem>[];
  readonly value: TResult;
}

type DraftPhase = "open" | "validating" | "locked";

interface StoredEntry<TItem> {
  readonly resultId: string;
  readonly revision: number;
  readonly item: TItem;
  readonly bytes: number;
}

interface AcceptedRequest {
  readonly signature: string;
  readonly receipt: ResultOperationReceipt;
}

/**
 * Host-owned, in-memory result draft. Operations are synchronous so a tool
 * request either commits completely or leaves the draft unchanged.
 */
export class ResultDraft<TItem, TResult, TItemContext, TResultContext> {
  readonly contractId: string;
  readonly limits: ResultDraftLimits;

  readonly #contract: ResultContract<
    TItem,
    TResult,
    TItemContext,
    TResultContext
  >;
  readonly #itemContext: TItemContext;
  readonly #resultContext: TResultContext;
  readonly #resultIdFactory: (sequence: number) => string;
  readonly #entries = new Map<string, StoredEntry<TItem>>();
  readonly #requests = new Map<string, AcceptedRequest>();
  #nextResultSequence = 1;
  #revision = 0;
  #totalBytes = 0;
  #phase: DraftPhase = "open";
  #finalization: Promise<FinalizedResult<TItem, TResult>> | undefined;
  #finalized: FinalizedResult<TItem, TResult> | undefined;

  constructor(
    options: ResultDraftOptions<TItem, TResult, TItemContext, TResultContext>,
  ) {
    this.contractId = options.contract.id;
    this.limits = resolveLimits(options.limits);
    this.#contract = options.contract;
    this.#itemContext = options.itemContext;
    this.#resultContext = options.resultContext;
    this.#resultIdFactory =
      options.resultIdFactory ?? ((sequence) => `result-${sequence}`);
  }

  get isLocked(): boolean {
    return this.#phase === "locked";
  }

  get revision(): number {
    return this.#revision;
  }

  get entryCount(): number {
    return this.#entries.size;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  get requestCount(): number {
    return this.#requests.size;
  }

  submitResult(input: SubmitResultInput): SubmitResultReceipt {
    const requestId = requireBoundedId(
      input.requestId,
      "requestId",
      this.limits.maxRequestIdChars,
    );
    if (!Object.hasOwn(input, "item")) {
      throw new ResultServiceError(
        "invalid-request",
        `${SUBMIT_RESULT_TOOL_NAME} requires an item.`,
      );
    }
    const signature = canonicalJson(
      { operation: "submit", requestId, item: input.item },
      "request",
    );
    const replay = this.#replay(requestId, signature);
    if (replay !== undefined) return replay as SubmitResultReceipt;
    this.#assertWritable();
    this.#assertRequestCapacity();

    const item = this.#validateItem(input.item);
    const stored = this.#prepareStoredItem(item, requestId);
    if (this.#entries.size >= this.limits.maxItems) {
      throw new ResultServiceError(
        "limit-exceeded",
        `The draft cannot exceed ${this.limits.maxItems} active items.`,
      );
    }
    this.#assertTotalBytes(this.#totalBytes + stored.bytes);
    const resultId = this.#nextResultId();
    const revision = ++this.#revision;
    this.#entries.set(resultId, { ...stored, resultId, revision });
    this.#totalBytes += stored.bytes;
    const receipt = freezeReceipt({
      operation: "submit",
      requestId,
      resultId,
      state: "accepted",
      revision,
    });
    this.#recordRequest(requestId, signature, receipt);
    return receipt as SubmitResultReceipt;
  }

  getEntries(): readonly ResultDraftEntry<TItem>[] {
    return Object.freeze(
      [...this.#entries.values()].map((entry) =>
        Object.freeze({
          resultId: entry.resultId,
          revision: entry.revision,
          item: entry.item,
        }),
      ),
    );
  }
  updateResult(input: UpdateResultInput): UpdateResultReceipt {
    const requestId = requireBoundedId(
      input.requestId,
      "requestId",
      this.limits.maxRequestIdChars,
    );
    const resultId = requireBoundedId(
      input.resultId,
      "resultId",
      this.limits.maxResultIdChars,
    );
    const operation = input.operation;
    if (operation !== "replace" && operation !== "withdraw") {
      throw new ResultServiceError(
        "invalid-request",
        "operation must be 'replace' or 'withdraw'.",
      );
    }
    if (operation === "replace" && !Object.hasOwn(input, "item")) {
      throw new ResultServiceError(
        "invalid-request",
        "replace requires a complete item.",
      );
    }
    if (operation === "withdraw" && Object.hasOwn(input, "item")) {
      throw new ResultServiceError(
        "invalid-request",
        "withdraw must not include an item.",
      );
    }

    const requestContent =
      operation === "replace"
        ? { operation, requestId, resultId, item: input.item }
        : { operation, requestId, resultId };
    const signature = canonicalJson(requestContent, "request");
    const replay = this.#replay(requestId, signature);
    if (replay !== undefined) return replay as UpdateResultReceipt;
    this.#assertWritable();
    this.#assertRequestCapacity();

    const entry = this.#entries.get(resultId);
    if (entry === undefined) {
      throw new ResultServiceError(
        "unknown-result",
        `Result '${resultId}' does not exist or has been withdrawn.`,
        [{ path: "resultId", message: "unknown active result" }],
      );
    }

    let receipt: UpdateResultReceipt;
    if (operation === "replace") {
      const item = this.#validateItem(input.item);
      const stored = this.#prepareStoredItem(item, requestId);
      this.#assertTotalBytes(this.#totalBytes - entry.bytes + stored.bytes);
      const revision = ++this.#revision;
      this.#entries.set(resultId, { ...stored, resultId, revision });
      this.#totalBytes += stored.bytes - entry.bytes;
      receipt = freezeReceipt({
        operation: "update",
        requestId,
        resultId,
        state: "replaced",
        revision,
      }) as UpdateResultReceipt;
    } else {
      const revision = ++this.#revision;
      this.#entries.delete(resultId);
      this.#totalBytes -= entry.bytes;
      receipt = freezeReceipt({
        operation: "update",
        requestId,
        resultId,
        state: "withdrawn",
        revision,
      }) as UpdateResultReceipt;
    }
    this.#recordRequest(requestId, signature, receipt);
    return receipt;
  }

  finalize(): Promise<FinalizedResult<TItem, TResult>> {
    if (this.#phase === "locked" && this.#finalized !== undefined) {
      return Promise.resolve(this.#finalized);
    }
    if (this.#finalization !== undefined) {
      return this.#finalization;
    }

    this.#phase = "validating";
    const items = Object.freeze(
      [...this.#entries.values()].map((entry) => entry.item),
    );
    this.#finalization = (async () => {
      try {
        let validation: ValidationResult<TResult>;
        try {
          validation = await this.#contract.validateResult(
            items,
            this.#resultContext,
          );
        } catch (error) {
          throw new ResultServiceError(
            "internal-error",
            "The full result validator failed.",
            [],
            { cause: error },
          );
        }
        if (!validation.ok) {
          throw new ResultServiceError(
            validation.code,
            validation.message,
            validation.issues,
          );
        }
        this.#phase = "locked";
        this.#finalized = Object.freeze({
          contractId: this.contractId,
          entries: this.getEntries(),
          value: validation.value,
        });
        return this.#finalized;
      } catch (error) {
        if (!this.isLocked) this.#phase = "open";
        throw normalizeServiceError(error);
      } finally {
        this.#finalization = undefined;
      }
    })();
    return this.#finalization;
  }

  #replay(
    requestId: string,
    signature: string,
  ): ResultOperationReceipt | undefined {
    const existing = this.#requests.get(requestId);
    if (existing === undefined) return undefined;
    if (existing.signature !== signature) {
      throw new ResultServiceError(
        "request-conflict",
        `requestId '${requestId}' was already used for a different request.`,
      );
    }
    return existing.receipt;
  }

  #assertWritable(): void {
    if (this.#phase !== "open") {
      throw new ResultServiceError(
        "locked-result",
        this.#phase === "locked"
          ? "The result draft is locked after successful validation."
          : "The result draft is being validated and cannot be changed.",
      );
    }
  }

  #assertRequestCapacity(): void {
    if (this.#requests.size >= this.limits.maxRequests) {
      throw new ResultServiceError(
        "limit-exceeded",
        `The draft cannot exceed ${this.limits.maxRequests} requests.`,
      );
    }
  }

  #recordRequest(
    requestId: string,
    signature: string,
    receipt: ResultOperationReceipt,
  ): void {
    this.#requests.set(requestId, Object.freeze({ signature, receipt }));
  }

  #validateItem(item: unknown): TItem {
    let validation: ValidationResult<TItem>;
    try {
      validation = this.#contract.validateItem(item, this.#itemContext);
    } catch (error) {
      throw new ResultServiceError(
        "internal-error",
        "The result item validator failed.",
        [],
        { cause: error },
      );
    }
    if (!validation.ok) {
      throw new ResultServiceError(
        validation.code,
        validation.message,
        validation.issues,
      );
    }
    return validation.value;
  }

  #prepareStoredItem(
    item: TItem,
    requestId: string,
  ): Pick<StoredEntry<TItem>, "item" | "bytes"> {
    const itemJson = canonicalJson(item, "item");
    const bytes = utf8Bytes(itemJson);
    if (bytes > this.limits.maxItemBytes) {
      throw new ResultServiceError(
        "limit-exceeded",
        `Item submitted by '${requestId}' exceeds ${this.limits.maxItemBytes} bytes.`,
      );
    }
    return {
      item: deepFreeze(JSON.parse(itemJson) as TItem),
      bytes,
    };
  }

  #assertTotalBytes(next: number): void {
    if (next > this.limits.maxTotalBytes) {
      throw new ResultServiceError(
        "limit-exceeded",
        `The draft cannot exceed ${this.limits.maxTotalBytes} bytes.`,
      );
    }
  }

  #nextResultId(): string {
    for (let attempts = 0; attempts < 100; attempts += 1) {
      const sequence = this.#nextResultSequence++;
      const resultId = this.#resultIdFactory(sequence);
      requireBoundedId(resultId, "resultId", this.limits.maxResultIdChars);
      if (!this.#entries.has(resultId)) return resultId;
    }
    throw new ResultServiceError(
      "internal-error",
      "The result id factory did not produce a unique id.",
    );
  }
}

const MAX_JSON_DEPTH = 64;

function resolveLimits(
  overrides: Partial<ResultDraftLimits> | undefined,
): ResultDraftLimits {
  const limits = Object.freeze({
    ...DEFAULT_RESULT_DRAFT_LIMITS,
    ...overrides,
  });
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ResultServiceError(
        "invalid-request",
        `Result draft limit '${name}' must be a positive safe integer.`,
      );
    }
  }
  return limits;
}

function requireBoundedId(
  value: unknown,
  name: "requestId" | "resultId",
  maxChars: number,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxChars
  ) {
    throw new ResultServiceError(
      "invalid-request",
      `${name} must be a non-empty string of at most ${maxChars} characters.`,
      [{ path: name, message: "invalid identifier" }],
    );
  }
  return value;
}

function canonicalJson(value: unknown, path: string): string {
  try {
    return encodeJson(value, path, new Set<object>(), 0);
  } catch (error) {
    if (error instanceof ResultServiceError) throw error;
    throw new ResultServiceError(
      "invalid-request",
      `${path} must be a finite JSON value.`,
      [{ path, message: "value is not JSON serializable" }],
      { cause: error },
    );
  }
}

function encodeJson(
  value: unknown,
  path: string,
  ancestors: Set<object>,
  depth: number,
): string {
  if (depth > MAX_JSON_DEPTH) {
    throw new ResultServiceError(
      "limit-exceeded",
      `${path} exceeds the maximum JSON depth of ${MAX_JSON_DEPTH}.`,
    );
  }
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new ResultServiceError(
          "invalid-request",
          `${path} must contain only finite numbers.`,
        );
      }
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new ResultServiceError(
        "invalid-request",
        `${path} contains a non-JSON value.`,
      );
  }

  const objectValue = value as object;
  if (ancestors.has(objectValue)) {
    throw new ResultServiceError(
      "invalid-request",
      `${path} contains a cycle.`,
    );
  }
  ancestors.add(objectValue);
  try {
    if (Array.isArray(value)) {
      return `[${value
        .map((entry, index) =>
          encodeJson(entry, `${path}[${index}]`, ancestors, depth + 1),
        )
        .join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new ResultServiceError(
        "invalid-request",
        `${path} must contain only plain JSON objects.`,
      );
    }
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => {
        const encoded = encodeJson(
          record[key],
          `${path}.${key}`,
          ancestors,
          depth + 1,
        );
        return `${JSON.stringify(key)}:${encoded}`;
      })
      .join(",")}}`;
  } finally {
    ancestors.delete(objectValue);
  }
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value) as T;
}

function freezeReceipt<T extends ResultOperationReceipt>(receipt: T): T {
  return Object.freeze({ ...receipt }) as unknown as T;
}

function normalizeServiceError(error: unknown): ResultServiceError {
  if (error instanceof ResultServiceError) return error;
  return new ResultServiceError(
    "internal-error",
    "The result service failed.",
    [],
    { cause: error },
  );
}
