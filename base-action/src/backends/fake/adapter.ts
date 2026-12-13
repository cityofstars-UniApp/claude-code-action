import {
  ContractValidationError,
  parseAgentRunRequest,
  type AgentBackend,
  type AgentRunRequest,
  type BackendContext,
  type BackendEvent,
  type BackendExecutionResult,
  type PreparedBackend,
} from "../../contracts";

export interface FakeBackendExecutor {
  execute(
    request: AgentRunRequest,
    context: BackendContext,
    emit: (event: BackendEvent) => Promise<void>,
  ): Promise<BackendExecutionResult>;
}

export function createFakeBackend(
  executor?: FakeBackendExecutor,
): AgentBackend {
  return {
    id: "fake",
    async prepare(input, context): Promise<PreparedBackend> {
      context.signal.throwIfAborted();
      const request = parseAgentRunRequest(input);
      if (request.backend !== "fake") {
        throw new ContractValidationError(
          "INVALID_INPUT",
          "Fake backend requires a fake request",
        );
      }
      const platform = process.platform;
      if (platform !== "linux" && platform !== "win32") {
        throw new ContractValidationError(
          "UNSUPPORTED_CAPABILITY",
          "Fake backend platform is unsupported",
        );
      }
      return {
        descriptor: {
          id: "fake",
          version: "local-fake@1",
          platform,
          architecture: process.arch,
          capabilities: new Set(["builtin", "local-fake"]),
        },
        execute: async (emit) => {
          if (executor === undefined) {
            return {
              status: "failure",
              error: {
                code: "UNSUPPORTED_CAPABILITY",
                message: "Fake backend execution is not composed",
              },
            };
          }
          return await executor.execute(request, context, emit);
        },
      };
    },
  };
}
