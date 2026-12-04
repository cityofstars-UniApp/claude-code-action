# Backends

| Backend                   | Managed routing                                                                 | Compatibility                           |
| ------------------------- | ------------------------------------------------------------------------------- | --------------------------------------- |
| [Claude](claude.md)       | Catalog role models, direct single/dual provider, or loopback Messages gateway  | Claude Agent SDK and direct Action path |
| [Codex](codex.md)         | Catalog role models, direct single/dual provider, or loopback Responses gateway | Separate closed Codex SDK candidate     |
| [CodeBuddy](codebuddy.md) | Native single-model CLI                                                         | Separate closed CodeBuddy SDK candidate |

Codex and Claude role models are strict `provider/model` references from [`src/providers/model-catalog.json`](../../../src/providers/model-catalog.json). One filled role is copied to the other. Equal models use a single-model route unless the provider requires a session header. Same-provider models use the provider directly when they share an effective key and need no custom header. Different providers, different same-provider keys, or session-header providers use a loopback gateway. CodeBuddy remains native and single-model.

[Shared runner and SDK layout](../README.md) · [Verification status](../../README.md#verification-status)
