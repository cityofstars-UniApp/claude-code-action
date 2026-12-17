import { z } from "zod";
import type {
  ResultContract,
  ValidationFailure,
} from "../mcp/result-contracts";
import { redactSecrets } from "../github/utils/sanitizer";

export const IMPLEMENTATION_RESULT_CONTRACT_ID = "implementation-result@1";

const MAX_TITLE_BYTES = 256;
const MAX_BODY_BYTES = 32 * 1024;
const HEADINGS = ["## Motivation", "## Changes", "## Testing"];
const HOST_MARKER = /<!--\s*agent[-_]/i;
const CLOSING_REFERENCE =
  /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s*:?\s*(?=(?:[\w.-]+\/[\w.-]+)?#\d|https?:\/\/|\[)/gi;

const itemSchema = z
  .object({
    prTitle: z.string().optional(),
    prBody: z.string().optional(),
  })
  .strict();

export type ImplementationResult = Readonly<z.infer<typeof itemSchema>>;
interface FinalizeContext {
  readonly requiresPullRequestText: () => Promise<boolean>;
}

function invalid(message: string, path = "item"): ValidationFailure {
  return {
    ok: false,
    code: "invalid-item",
    message,
    issues: [{ path, message }],
  };
}

export function implementationResultContract(
  issueNumber: number,
  credentials: readonly string[] = [],
): ResultContract<
  ImplementationResult,
  ImplementationResult,
  undefined,
  FinalizeContext
> {
  return Object.freeze({
    id: IMPLEMENTATION_RESULT_CONTRACT_ID,
    schema: itemSchema,
    descriptor: Object.freeze({
      id: IMPLEMENTATION_RESULT_CONTRACT_ID,
      itemKinds: Object.freeze([
        { kind: "implementation", fields: ["prTitle", "prBody"] },
      ]),
      wholeRule:
        "Submit one item. A draft PR with changes requires both fields.",
      description:
        "Optional draft PR title and body. The Host computes Git and publication facts.",
    }),
    validateItem(item: unknown) {
      const input = itemSchema.safeParse(item);
      if (!input.success)
        return invalid("Only prTitle and prBody are permitted.");
      const { prTitle, prBody } = input.data;
      if (
        credentials.some(
          (key) => key && (prTitle?.includes(key) || prBody?.includes(key)),
        )
      )
        return invalid("PR prose contains a runtime credential.");
      if (
        prTitle !== undefined &&
        (prTitle.trim() !== prTitle ||
          prTitle.length === 0 ||
          Buffer.byteLength(prTitle) > MAX_TITLE_BYTES ||
          /[\x00-\x1f\x7f]/.test(prTitle) ||
          HOST_MARKER.test(prTitle) ||
          redactSecrets(prTitle) !== prTitle ||
          [...prTitle.matchAll(CLOSING_REFERENCE)].length > 0)
      )
        return invalid(
          "The PR title must be bounded, single-line text.",
          "item.prTitle",
        );
      if (prBody !== undefined) {
        if (
          Buffer.byteLength(prBody) > MAX_BODY_BYTES ||
          /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prBody) ||
          HOST_MARKER.test(prBody) ||
          redactSecrets(prBody) !== prBody
        ) {
          return invalid(
            "The PR body exceeds publication limits or contains a reserved value.",
            "item.prBody",
          );
        }
        const lines = prBody.split(/\r?\n/u);
        const headings = lines.filter((line) =>
          /^ {0,3}##(?:\s|$)/u.test(line),
        );
        if (
          headings.length !== HEADINGS.length ||
          headings.some((heading, i) => heading !== HEADINGS[i])
        ) {
          return invalid(
            "The PR body must have Motivation, Changes, and Testing sections in order.",
            "item.prBody",
          );
        }
        const motivation = lines.slice(
          lines.indexOf(HEADINGS[0]!) + 1,
          lines.indexOf(HEADINGS[1]!),
        );
        if (
          !motivation.includes(`Fixes #${issueNumber}`) ||
          [...prBody.matchAll(CLOSING_REFERENCE)].length !== 1
        ) {
          return invalid(
            "Motivation must contain one Fixes reference to the authorized Issue.",
            "item.prBody",
          );
        }
      }
      return { ok: true as const, value: Object.freeze(input.data) };
    },
    async validateResult(
      items: readonly ImplementationResult[],
      context: FinalizeContext,
    ) {
      if (items.length === 0) {
        return {
          ...invalid("Submit an implementation result."),
          code: "missing-result" as const,
        };
      }
      if (items.length !== 1)
        return invalid("Submit exactly one implementation result.");
      const value = items[0]!;
      if (
        (await context.requiresPullRequestText()) &&
        (value.prTitle === undefined || value.prBody === undefined)
      ) {
        return invalid("The changed draft PR requires a title and body.");
      }
      return { ok: true as const, value };
    },
  });
}
