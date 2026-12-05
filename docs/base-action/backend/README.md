# Backends

| Backend                   | Managed routing                                                                 | Additional internal code                       |
| ------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------- |
| [Claude](claude.md)       | Catalog role models, direct single/dual provider, or loopback Messages gateway  | Closed SDK candidate; not a public Action path |
| [Codex](codex.md)         | Catalog role models, direct single/dual provider, or loopback Responses gateway | Closed SDK candidate; not a public Action path |
| [CodeBuddy](codebuddy.md) | Native single-model CLI                                                         | Closed SDK candidate; not a public Action path |

Codex and Claude role models are strict `provider/model` references from [`src/providers/model-catalog.json`](../../../src/providers/model-catalog.json). Both roles are required. Equal models use a single-model route unless the provider requires a session header. Same-provider models use the provider directly when they share an effective key and need no custom header. Different providers, different same-provider keys, or session-header providers use a loopback gateway. CodeBuddy remains native and single-model.

[Shared runner and managed layout](../README.md) · [Verification status](../../README.md#verification-status)
