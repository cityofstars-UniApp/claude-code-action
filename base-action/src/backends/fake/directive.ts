import { YAML } from "bun";

import {
  FAKE_DIRECTIVE_MAX_BYTES,
  fakeDirectiveSchema,
  type FakeDirective,
} from "./types";

const OPEN = '<local-fake-backend version="1">';
const CLOSE = "</local-fake-backend>";

export class FakeDirectiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FakeDirectiveError";
  }
}

export function parseFakeDirective(
  text: string,
  expectedNodeId: string,
): FakeDirective {
  if (typeof text !== "string" || text.includes("\0")) {
    throw new FakeDirectiveError("Fake prompt must be text without NUL");
  }
  if (Buffer.byteLength(text, "utf8") > FAKE_DIRECTIVE_MAX_BYTES) {
    throw new FakeDirectiveError("Fake prompt exceeds 64 KiB");
  }
  if (
    countOccurrences(text, OPEN) !== 1 ||
    countOccurrences(text, CLOSE) !== 1
  ) {
    throw new FakeDirectiveError(
      "Fake prompt must contain exactly one local-fake-backend block",
    );
  }
  const start = text.indexOf(OPEN);
  const end = text.indexOf(CLOSE, start + OPEN.length);
  if (
    start < 0 ||
    end < 0 ||
    text.slice(0, start).trim() !== "" ||
    text.slice(end + CLOSE.length).trim() !== ""
  ) {
    throw new FakeDirectiveError("Fake prompt contains unexpected text");
  }
  const payload = text.slice(start + OPEN.length, end).trim();
  if (payload.length === 0) {
    throw new FakeDirectiveError("Fake directive payload is empty");
  }

  let raw: unknown;
  try {
    raw = YAML.parse(payload);
  } catch {
    throw new FakeDirectiveError("Fake directive contains invalid YAML");
  }
  const parsed = fakeDirectiveSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.join(".") || "<root>";
    throw new FakeDirectiveError(
      `Fake directive is invalid: ${path}: ${
        first?.message ?? "schema validation failed"
      }`,
    );
  }
  if (parsed.data.node !== expectedNodeId) {
    throw new FakeDirectiveError(
      `Fake directive node ${parsed.data.node} does not match ${expectedNodeId}`,
    );
  }
  return Object.freeze({
    node: parsed.data.node,
    steps: Object.freeze(parsed.data.steps.map((step) => Object.freeze(step))),
  }) as FakeDirective;
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = text.indexOf(needle, offset);
    if (index < 0) return count;
    count += 1;
    offset = index + needle.length;
  }
}
