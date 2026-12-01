/**
 * Public entry point for the backend-neutral execution contracts.
 *
 * The runner, adapters and artifact layer import from here. `BackendId` and
 * `PolicyProfile` are the registry's canonical types, re-exported rather than
 * redeclared so the contract and the pinned candidate registry cannot drift.
 *
 * Usage for the next module:
 *
 * ```ts
 * // 1. Host entry point: read the operator-managed policy file once and build
 * //    a trusted context. Evidence records are trusted only after the verifier
 * //    confirms them; use createTrustedHostContextAsync() for an async
 * //    verifier. credentialGrants authorize credential refs for env/header
 * //    names independently of the env-name-only toolEnvGrants.
 * const policy = parseHostPolicyFile(hostPolicyJson);
 * const host = createTrustedHostContext(policy, hostOwnedMcpServers, {
 *   verifyExternalControl: (evidence) => verifyEvidence(evidence),
 *   credentialGrants: [
 *     { ref: "GITHUB_TOKEN", envNames: ["GITHUB_TOKEN"] },
 *   ],
 * });
 *
 * // 2. Turn raw action / agent_config input into a typed request.
 * const request = parseAgentRunRequest(rawConfig);
 *
 * // 3. Host-aware validation before any backend or extension starts.
 * const { request: checked, paths } = await validateRunRequest(request, host);
 *
 * // 4. Adapters emit only BackendEvent values; the runner owns
 * //    run.started / run.finished. Validate each emitted event with
 * //    parseBackendEvent() and read structuredOutput by presence, not truth.
 * const outcome: AgentRunOutcome = await parseAgentRunOutcome(rawOutcome);
 * ```
 */
export * from "./errors";
export * from "./schemas";
export type { BackendId, PolicyProfile } from "../backends/registry";
