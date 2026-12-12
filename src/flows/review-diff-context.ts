import {
  buildLineRangeIndex,
  type LineRange,
  type LineRangeIndex,
} from "../shared/line-ranges";

export interface ReviewDiffValidationContext {
  readonly diffLineIndex: LineRangeIndex;
}

/**
 * The production review-diff context entry shared by the v2 workflow runtime and its regression
 * tests. It accepts only compact snapshot ranges.
 */
export function buildReviewDiffContext(
  lineRanges: Readonly<Record<string, readonly LineRange[]>>,
): ReviewDiffValidationContext {
  return { diffLineIndex: buildLineRangeIndex(lineRanges) };
}
