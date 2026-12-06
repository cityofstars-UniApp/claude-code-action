import { describe, expect, test } from "bun:test";

import {
  ResultServiceError,
  commentReplyContract,
  type CommentReplyItem,
  type CommentReplyResult,
} from "../src/mcp/result-contracts";
import { ResultDraft, type ResultDraftOptions } from "../src/mcp/result-draft";

function commentDraft(
  overrides: Partial<
    ResultDraftOptions<
      CommentReplyItem,
      CommentReplyResult,
      undefined,
      undefined
    >
  > = {},
) {
  return new ResultDraft<
    CommentReplyItem,
    CommentReplyResult,
    undefined,
    undefined
  >({
    contract: commentReplyContract,
    itemContext: undefined,
    resultContext: undefined,
    ...overrides,
  });
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof ResultServiceError ? error.code : undefined;
  }
  return undefined;
}

describe("ResultDraft", () => {
  test("returns the original receipt for an idempotent submit", () => {
    const draft = commentDraft();
    const input = {
      requestId: "request-1",
      item: { kind: "reply", body: "Reply" },
    };
    const first = draft.submitResult(input);
    const replay = draft.submitResult({
      requestId: "request-1",
      item: { body: "Reply", kind: "reply" },
    });

    expect(replay).toBe(first);
    expect(first).toMatchObject({
      operation: "submit",
      requestId: "request-1",
      resultId: "result-1",
      state: "accepted",
      revision: 1,
    });
    expect(draft.entryCount).toBe(1);
    expect(draft.requestCount).toBe(1);
  });

  test("rejects reuse of requestId for different content", () => {
    const draft = commentDraft();
    draft.submitResult({
      requestId: "same",
      item: { kind: "reply", body: "First" },
    });

    expect(
      errorCode(() =>
        draft.submitResult({
          requestId: "same",
          item: { kind: "reply", body: "Second" },
        }),
      ),
    ).toBe("request-conflict");
    expect(draft.getEntries()[0]?.item.body).toBe("First");
  });

  test("replace commits atomically and withdraw removes the active item", () => {
    const draft = commentDraft();
    const submitted = draft.submitResult({
      requestId: "submit",
      item: { kind: "reply", body: "First" },
    });
    const replaced = draft.updateResult({
      requestId: "replace",
      resultId: submitted.resultId,
      operation: "replace",
      item: { kind: "reply", body: "Second" },
    });

    expect(replaced.state).toBe("replaced");
    expect(draft.getEntries()[0]?.item.body).toBe("Second");
    const beforeInvalid = draft.getEntries()[0];

    expect(
      errorCode(() =>
        draft.updateResult({
          requestId: "bad-replace",
          resultId: submitted.resultId,
          operation: "replace",
          item: { kind: "reply", body: "" },
        }),
      ),
    ).toBe("invalid-item");
    expect(draft.getEntries()[0]).toEqual(beforeInvalid);

    const withdrawn = draft.updateResult({
      requestId: "withdraw",
      resultId: submitted.resultId,
      operation: "withdraw",
    });
    expect(withdrawn.state).toBe("withdrawn");
    expect(draft.entryCount).toBe(0);
    expect(
      errorCode(() =>
        draft.updateResult({
          requestId: "withdraw-again",
          resultId: submitted.resultId,
          operation: "withdraw",
        }),
      ),
    ).toBe("unknown-result");
  });

  test("freezes stored items against caller mutation", () => {
    const draft = commentDraft();
    const item = { kind: "reply", body: "Original" };
    draft.submitResult({ requestId: "submit", item });
    item.body = "Mutated";

    expect(draft.getEntries()[0]?.item.body).toBe("Original");
    expect(Object.isFrozen(draft.getEntries()[0]?.item)).toBe(true);
  });

  test("enforces byte, item, request, and id limits", () => {
    const tooLarge = commentDraft({ limits: { maxItemBytes: 20 } });
    expect(
      errorCode(() =>
        tooLarge.submitResult({
          requestId: "large",
          item: { kind: "reply", body: "x".repeat(100) },
        }),
      ),
    ).toBe("limit-exceeded");

    const oneItem = commentDraft({ limits: { maxItems: 1 } });
    oneItem.submitResult({
      requestId: "one",
      item: { kind: "reply", body: "one" },
    });
    expect(
      errorCode(() =>
        oneItem.submitResult({
          requestId: "two",
          item: { kind: "reply", body: "two" },
        }),
      ),
    ).toBe("limit-exceeded");

    const oneRequest = commentDraft({ limits: { maxRequests: 1 } });
    oneRequest.submitResult({
      requestId: "one",
      item: { kind: "reply", body: "one" },
    });
    expect(
      errorCode(() =>
        oneRequest.submitResult({
          requestId: "two",
          item: { kind: "reply", body: "two" },
        }),
      ),
    ).toBe("limit-exceeded");

    const shortIds = commentDraft({
      limits: { maxRequestIdChars: 4, maxResultIdChars: 4 },
    });
    expect(
      errorCode(() =>
        shortIds.submitResult({
          requestId: "long",
          item: { kind: "reply", body: "one" },
        }),
      ),
    ).toBe("invalid-request");
  });

  test("full validation can fail, unblock, and then lock the draft", async () => {
    const draft = commentDraft();
    const missing = draft.finalize().catch((error) => error);

    expect(await missing).toBeInstanceOf(ResultServiceError);
    expect(draft.isLocked).toBe(false);

    const receipt = draft.submitResult({
      requestId: "submit",
      item: { kind: "reply", body: "Ready" },
    });
    const finalized = await draft.finalize();

    expect(finalized.value.reply.body).toBe("Ready");
    expect(finalized.entries).toHaveLength(1);
    expect(draft.isLocked).toBe(true);
    expect(
      draft.submitResult({
        requestId: "submit",
        item: { kind: "reply", body: "Ready" },
      }),
    ).toBe(receipt);
    expect(
      errorCode(() =>
        draft.submitResult({
          requestId: "blocked",
          item: { kind: "reply", body: "Blocked" },
        }),
      ),
    ).toBe("locked-result");
    expect((await draft.finalize()).value.reply.body).toBe("Ready");
  });
});
