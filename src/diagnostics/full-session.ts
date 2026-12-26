import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export function githubCredentials(token?: string): string[] {
  return [
    ...new Set(
      [
        token,
        process.env.GITHUB_TOKEN,
        process.env.DEFAULT_WORKFLOW_TOKEN,
        process.env.GH_TOKEN,
      ]
        .map((v) => v?.trim())
        .filter((v): v is string => !!v),
    ),
  ];
}

export function githubRedactor(tokens: readonly string[]) {
  const secrets = tokens
    .filter(Boolean)
    .flatMap((token) => [
      token,
      encodeURIComponent(token),
      JSON.stringify(token).slice(1, -1),
      Buffer.from("x-access-token:" + token).toString("base64"),
    ])
    .sort((a, b) => b.length - a.length);
  return (text: string) => {
    for (const secret of secrets) text = text.split(secret).join("[REDACTED]");
    return text;
  };
}

export type ObserveSession = (source: string, data: unknown) => void;

// The spool lives outside stage roots so cleanup cannot erase prior turns.
export class FullSession {
  readonly turns: {
    index: number;
    kind: string;
    parts: string[];
    startedAt: string;
    incomplete: boolean;
    sessionId?: string;
    threadId?: string;
    finishedAt?: string;
    status?: string;
  }[] = [];
  #seq = 0;
  #bytes = 0;
  readonly #redact;
  constructor(
    private root: string,
    private nodeId: string,
    private attemptIndex: number,
    tokens: readonly string[],
  ) {
    this.#redact = githubRedactor(tokens);
  }
  observe: ObserveSession = (source, data) => {
    const connection =
      source === "mcp.lifecycle" &&
      (data as { phase?: string }).phase === "opened";
    if (connection || !this.turns.length) {
      this.turns.push({
        index: this.turns.length + 1,
        kind: this.turns.length ? "resume" : "initial",
        startedAt: new Date().toISOString(),
        parts: [],
        incomplete: false,
      });
      this.#bytes = 0;
    }
    const turn = this.turns.at(-1)!;
    try {
      if (data && typeof data === "object") {
        const record = data as Record<string, unknown>;
        if (source === "native") {
          if (typeof record.thread_id === "string")
            turn.threadId = this.#redact(record.thread_id);
          if (typeof record.session_id === "string")
            turn.sessionId = this.#redact(record.session_id);
        }
        if (source === "turn.finished" || source === "turn.failed") {
          turn.finishedAt = new Date().toISOString();
          turn.status =
            typeof record.status === "string" ? record.status : "failure";
          const session = record.session as { id?: string } | undefined;
          if (session?.id) turn.sessionId = this.#redact(session.id);
        }
      }
      const line =
        this.#redact(
          JSON.stringify({
            version: 1,
            nodeId: this.nodeId,
            attemptIndex: this.attemptIndex,
            turnIndex: turn.index,
            turnKind: turn.kind,
            seq: ++this.#seq,
            at: new Date().toISOString(),
            source,
            data,
          }),
        ) + "\n";
      const bytes = Buffer.byteLength(line);
      if (!turn.parts.length || this.#bytes + bytes > 5 * 1024 * 1024) {
        turn.parts.push(join(this.root, "session-" + randomUUID()));
        this.#bytes = 0;
      }
      appendFileSync(turn.parts.at(-1)!, line, { mode: 0o600 });
      this.#bytes += bytes;
    } catch {
      turn.incomplete = true;
      this.#bytes = Infinity;
    }
  };
  read(index: number, part: number): string {
    return readFileSync(this.turns[index]!.parts[part]!, "utf8");
  }
}
