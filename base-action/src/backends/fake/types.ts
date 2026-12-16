import { z } from "zod";
import { isAbsolute } from "node:path";

export const FAKE_DIRECTIVE_MAX_BYTES = 64 * 1024;
export const FAKE_DIRECTIVE_MAX_STEPS = 128;
export const FAKE_SLEEP_MAX_MS = 60_000;
export const FAKE_SLEEP_TOTAL_MAX_MS = 120_000;

const safeToken = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@/-]+$/);
const absolutePath = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0") && isAbsolute(value), {
    message: "expected an absolute path",
  });
const argumentRecord = z.record(z.string(), z.unknown());

const readArgumentsSchema = z
  .object({
    file_path: z.string(),
    offset: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    allow_large: z.boolean().optional(),
  })
  .strict();
const globArgumentsSchema = z
  .object({
    pattern: z.string(),
    path: z.string().optional(),
  })
  .strict();
const grepArgumentsSchema = z
  .object({
    pattern: z.string(),
    path: z.string().optional(),
    glob: z.string().optional(),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
    "-B": z.number().int().nonnegative().optional(),
    "-A": z.number().int().nonnegative().optional(),
    "-C": z.number().int().nonnegative().optional(),
    context: z.number().int().nonnegative().optional(),
    "-n": z.boolean().optional(),
    "-i": z.boolean().optional(),
    "-o": z.boolean().optional(),
    type: z.string().optional(),
    head_limit: z.number().int().nonnegative().optional(),
    offset: z.number().int().nonnegative().optional(),
    multiline: z.boolean().optional(),
  })
  .strict();

export const fakeWorkspaceToolSchema = z.enum(["Read", "Glob", "Grep"]);
export const fakeResultToolSchema = z.enum(["submit_result", "update_result"]);

const workspaceStepSchema = z
  .object({
    kind: z.literal("workspace"),
    tool: fakeWorkspaceToolSchema,
    arguments: argumentRecord,
  })
  .strict()
  .superRefine((value, context) => {
    const schema =
      value.tool === "Read"
        ? readArgumentsSchema
        : value.tool === "Glob"
          ? globArgumentsSchema
          : grepArgumentsSchema;
    const parsed = schema.safeParse(value.arguments);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["arguments", ...issue.path],
          message: issue.message,
        });
      }
    }
  });

const resultStepSchema = z
  .object({
    kind: z.literal("result"),
    tool: fakeResultToolSchema,
    arguments: argumentRecord,
  })
  .strict();

const sleepStepSchema = z
  .object({
    kind: z.literal("sleep"),
    durationMs: z.number().int().positive().max(FAKE_SLEEP_MAX_MS),
  })
  .strict();

const stepText = z
  .string()
  .max(16_384)
  .refine((value) => !value.includes("\0"));
const writeStepSchema = z
  .object({
    kind: z.literal("write"),
    path: z
      .string()
      .max(1_024)
      .regex(/^[A-Za-z0-9._/-]+$/)
      .refine((value) =>
        value
          .split("/")
          .every((part) => part && ![".", "..", ".git"].includes(part)),
      ),
    content: stepText,
  })
  .strict();
const patchStepSchema = z
  .object({ kind: z.literal("patch"), diff: stepText })
  .strict();
const shellStepSchema = z
  .object({
    kind: z.literal("shell"),
    script: stepText,
    exitCode: z.number().int().min(0).max(125).optional(),
  })
  .strict();

export const fakeStepSchema = z.union([
  workspaceStepSchema,
  resultStepSchema,
  sleepStepSchema,
  writeStepSchema,
  patchStepSchema,
  shellStepSchema,
]);

export const fakeDirectiveSchema = z
  .object({
    node: safeToken,
    steps: z.array(fakeStepSchema).max(FAKE_DIRECTIVE_MAX_STEPS),
  })
  .strict()
  .superRefine((value, context) => {
    const totalSleepMs = value.steps.reduce(
      (total, step) =>
        step.kind === "sleep" ? total + step.durationMs : total,
      0,
    );
    if (totalSleepMs > FAKE_SLEEP_TOTAL_MAX_MS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["steps"],
        message: `sleep steps exceed the ${FAKE_SLEEP_TOTAL_MAX_MS}ms total budget`,
      });
    }
  });

export type FakeWorkspaceTool = z.infer<typeof fakeWorkspaceToolSchema>;
export type FakeResultTool = z.infer<typeof fakeResultToolSchema>;
export type FakeStep = z.infer<typeof fakeStepSchema>;
export interface FakeDirective {
  readonly node: string;
  readonly steps: readonly FakeStep[];
}

export const fakeMcpServerSchema = z
  .object({
    command: absolutePath,
    args: z.array(z.string().max(4_096)).max(128),
    env: z.record(z.string(), z.string()).optional(),
    cwd: absolutePath.optional(),
  })
  .strict();
export type FakeMcpServer = z.infer<typeof fakeMcpServerSchema>;

export const fakeCliInvocationSchema = z
  .object({
    version: z.literal(1),
    promptFile: absolutePath,
    nodeId: safeToken,
    sessionId: safeToken,
    workspaceMcp: fakeMcpServerSchema,
    resultMcp: fakeMcpServerSchema,
    resultFile: absolutePath,
    workspaceWrite: z.literal(true).optional(),
  })
  .strict();
export type FakeCliInvocation = z.infer<typeof fakeCliInvocationSchema>;
