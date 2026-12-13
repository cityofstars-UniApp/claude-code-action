#!/usr/bin/env bun
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { runLocalScenario } from "./scenario-runner";

const parsed = parseArgs({
  options: {
    flow: { type: "string" },
    case: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});
const flow = parsed.values.flow;
const testCase = parsed.values.case;
if (!flow || !testCase) {
  process.stderr.write(
    "usage: bun run e2e:local --flow <flow> --case <case> [--keep]\n",
  );
  process.exit(2);
}
const result = await runLocalScenario({
  root: resolve(import.meta.dir, "../.."),
  flow,
  case: testCase,
  keep: parsed.values.keep === true,
});
process.stdout.write(
  [
    `scenario: ${flow}/${testCase}`,
    `status: ${result.ok ? "PASS" : "FAIL"}`,
    `report: ${result.reportPath}`,
    ...result.failures.map((failure) => `failure: ${failure}`),
  ].join("\n") + "\n",
);
process.exit(result.ok ? 0 : 1);
