export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export type LineRangeIndex = ReadonlyMap<string, readonly LineRange[]>;

function invalidRange(index: number, message: string): never {
  throw new TypeError(`Invalid line range at index ${index}: ${message}`);
}

/**
 * Copies, validates, sorts, and coalesces inclusive line ranges. The original
 * ranges are never mutated and are not required to be sorted.
 */
export function normalizeLineRanges(
  ranges: readonly LineRange[],
): readonly LineRange[] {
  if (!Array.isArray(ranges)) {
    throw new TypeError("Line ranges must be an array.");
  }

  const sorted = ranges.map((range, index) => {
    if (typeof range !== "object" || range === null) {
      invalidRange(index, "expected an object");
    }
    const { start, end } = range;
    if (!Number.isSafeInteger(start) || start <= 0) {
      invalidRange(index, "start must be a positive safe integer");
    }
    if (!Number.isSafeInteger(end) || end < start) {
      invalidRange(index, "end must be a safe integer at or after start");
    }
    return { start, end };
  });
  sorted.sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );

  const normalized: LineRange[] = [];
  for (const range of sorted) {
    const last = normalized.at(-1);
    const adjacent =
      last !== undefined &&
      last.end < Number.MAX_SAFE_INTEGER &&
      range.start === last.end + 1;
    if (last !== undefined && (range.start <= last.end || adjacent)) {
      if (range.end > last.end) {
        normalized[normalized.length - 1] = Object.freeze({
          start: last.start,
          end: range.end,
        });
      }
      continue;
    }
    normalized.push(Object.freeze({ start: range.start, end: range.end }));
  }
  return Object.freeze(normalized);
}

/** Tests membership in sorted, non-overlapping inclusive ranges. */
export function rangesContainLine(
  ranges: readonly LineRange[],
  line: number,
): boolean {
  if (!Number.isSafeInteger(line) || line <= 0) return false;

  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const midpoint = low + Math.floor((high - low) / 2);
    const range = ranges[midpoint]!;
    if (line < range.start) {
      high = midpoint - 1;
    } else if (line > range.end) {
      low = midpoint + 1;
    } else {
      return true;
    }
  }
  return false;
}
/**
 * Builds a compact path index without enumerating individual diff lines.
 * Callers pass the complete snapshot record so empty paths remain visible.
 */
export function buildLineRangeIndex(
  lineRanges: Readonly<Record<string, readonly LineRange[]>>,
): LineRangeIndex {
  const index = new Map<string, readonly LineRange[]>();
  for (const [path, ranges] of Object.entries(lineRanges)) {
    index.set(path, normalizeLineRanges(ranges));
  }
  return index;
}
