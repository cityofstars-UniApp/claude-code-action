#!/usr/bin/env bun
import { isAbsolute } from "node:path";

import { connectResultStdioBridge } from "./result-stdio-bridge";

const socketPath = process.argv[2];
if (!socketPath || socketPath.includes("\0") || !isAbsolute(socketPath)) {
  process.stderr.write("result bridge requires an absolute socket path\n");
  process.exit(1);
}

try {
  const bridge = await connectResultStdioBridge({
    socketPath,
    onError: () => {
      process.stderr.write("result broker connection failed\n");
    },
  });
  const finish = () => bridge.disconnect();
  process.once("SIGTERM", finish);
  process.once("SIGINT", finish);
  process.stdin.once("end", finish);
} catch {
  process.stderr.write("result broker is unavailable\n");
  process.exit(1);
}
