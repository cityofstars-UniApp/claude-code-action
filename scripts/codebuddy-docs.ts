export const codebuddyRuntimeEnvironment = {
  apiKey: {
    environment: "CODEBUDDY_API_KEY",
    actionInput: "codebuddy_api_key",
    repositorySecret: "CODEBUDDY_API_KEY",
  },
  internetEnvironment: {
    environment: "CODEBUDDY_INTERNET_ENVIRONMENT",
    actionInput: "codebuddy_internet_environment",
    repositoryVariable: "CODEBUDDY_INTERNET_ENVIRONMENT",
    defaultValue: "internal",
  },
  systemCa: {
    useSystemCa: "NODE_USE_SYSTEM_CA",
    extraCaCerts: "NODE_EXTRA_CA_CERTS",
    bundle: "/etc/ssl/certs/ca-certificates.crt",
  },
  model: {
    actionInput: "model",
    reusableInput: "codebuddy_model",
    repositoryVariable: "CODEBUDDY_MODEL",
    flag: "--model",
  },
} as const;

export function renderCodebuddyRuntimeEnvironment(): string {
  const { apiKey, internetEnvironment, systemCa, model } =
    codebuddyRuntimeEnvironment;
  return [
    "| Runtime setting | Action and repository source | Managed CLI behavior |",
    "| --- | --- | --- |",
    `| \`${apiKey.environment}\` | Secret \`${apiKey.repositorySecret}\` mapped to Action input \`${apiKey.actionInput}\` | Injected only into the selected CodeBuddy managed process. The value is never rendered in documentation or logs. |`,
    `| \`${internetEnvironment.environment}\` | Repository variable \`${internetEnvironment.repositoryVariable}\` mapped to Action input \`${internetEnvironment.actionInput}\`; default \`${internetEnvironment.defaultValue}\` | Injected only into the CodeBuddy CLI environment. The CLI has no documented argument for this setting. |`,
    `| \`${systemCa.useSystemCa}\` | Host fixed setting | Allows Node runtimes that support system certificates to trust the hosted runner CA store. |`,
    `| \`${systemCa.extraCaCerts}\` | Host fixed setting: \`${systemCa.bundle}\` | Explicit CA bundle available read-only inside Bubblewrap for bundled Node runtimes. TLS verification remains enabled. |`,
    `| CLI model | Action input \`${model.actionInput}\` (ordinary workflows map \`${model.repositoryVariable}\`; the reusable workflow exposes \`${model.reusableInput}\`) | A non-empty value adds \`${model.flag} <value>\`; an empty value leaves the CodeBuddy CLI default model unchanged. |`,
  ].join("\n");
}

export const codebuddyDocsBlocks = {
  "codebuddy-runtime-environment": renderCodebuddyRuntimeEnvironment,
};
