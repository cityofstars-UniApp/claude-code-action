import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import type { Duplex } from "node:stream";

export interface JsonRpcBridgeStreams {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly socket: Duplex;
}

export type BridgeErrorHandler = (error: Error) => void;

/**
 * Bidirectionally forwards raw MCP stdio frames to the host-owned broker.
 * Framing and JSON-RPC parsing stay in the broker so the sandbox bridge has no
 * repository, credential, or protocol authority.
 */
export function bridgeJsonRpcStreams(
  streams: JsonRpcBridgeStreams,
  onError: BridgeErrorHandler = () => {},
): () => void {
  const { input, output, socket } = streams;
  const endSocket = () => socket.end();
  const reportError = (error: Error) => {
    try {
      onError(error);
    } catch {
      // A diagnostics callback must not destabilize the forwarding loop.
    }
  };

  input.pipe(socket, { end: false });
  socket.pipe(output, { end: false });
  input.once("end", endSocket);
  socket.on("error", reportError);

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    input.unpipe(socket);
    socket.unpipe(output);
    input.removeListener("end", endSocket);
    socket.removeListener("error", reportError);
  };
}

export interface ConnectResultStdioBridgeOptions {
  readonly socketPath: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly onError?: BridgeErrorHandler;
  /** Test seam. Production callers use node:net directly. */
  readonly socketFactory?: (socketPath: string) => Socket;
}

export interface ResultStdioBridgeHandle {
  readonly socket: Socket;
  disconnect(): void;
}

export async function connectResultStdioBridge(
  options: ConnectResultStdioBridgeOptions,
): Promise<ResultStdioBridgeHandle> {
  assertUnixSocketPath(options.socketPath);
  const socket = (options.socketFactory ?? createConnection)(
    options.socketPath,
  );
  await waitForConnection(socket);

  const detach = bridgeJsonRpcStreams(
    {
      input: options.input ?? process.stdin,
      output: options.output ?? process.stdout,
      socket,
    },
    options.onError,
  );
  let disconnected = false;
  return Object.freeze({
    socket,
    disconnect(): void {
      if (disconnected) return;
      disconnected = true;
      detach();
      socket.destroy();
    },
  });
}

function waitForConnection(socket: Socket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onConnect = () => {
      socket.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      socket.off("connect", onConnect);
      socket.destroy();
      reject(error);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

function assertUnixSocketPath(socketPath: string): void {
  if (process.platform === "win32") {
    throw new Error("The result stdio bridge requires a Unix-domain socket.");
  }
  if (
    typeof socketPath !== "string" ||
    socketPath === "" ||
    socketPath.includes("\0") ||
    !isAbsolute(socketPath)
  ) {
    throw new Error(
      "The result stdio bridge requires an absolute Unix socket path.",
    );
  }
}
