#!/usr/bin/env bun
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { runLocalScenario } from "./scenario-runner";
import { runWriteFlowScenario } from "./write-flow-runner";

const parsed = parseArgs({
  options: {
    flow: { type: "string" },
    case: { type: "string" },
    keep: { type: "boolean", default: false },
    "max-parallel-nodes": { type: "string", default: "1" },
  },
});
const flow = parsed.values.flow;
const testCase = parsed.values.case;
const maxParallelNodes = Number(parsed.values["max-parallel-nodes"]);
if (!flow || !testCase) {
  process.stderr.write(
    "usage: bun run e2e:local --flow <flow> --case <case> [--max-parallel-nodes <1..8>] [--keep]\n",
  );
  process.exit(2);
}
if (
  !Number.isSafeInteger(maxParallelNodes) ||
  maxParallelNodes < 1 ||
  maxParallelNodes > 8
) {
  process.stderr.write("--max-parallel-nodes must be an integer from 1 to 8\n");
  process.exit(2);
}
const options = {
  root: resolve(import.meta.dir, "../.."),
  flow,
  case: testCase,
  keep: parsed.values.keep === true,
  maxParallelNodes,
};
const result =
  flow === "implement" || flow === "implement-pr"
    ? await runWriteFlowScenario({ ...options, flow })
    : await runLocalScenario(options);
process.stdout.write(
  [
    `scenario: ${flow}/${testCase}`,
    `max parallel nodes: ${maxParallelNodes}`,
    `status: ${result.ok ? "PASS" : "FAIL"}`,
    `report: ${result.reportPath}`,
    ...result.failures.map((failure) => `failure: ${failure}`),
  ].join("\n") + "\n",
);
process.exit(result.ok ? 0 : 1);
