# pi-codex-kit

Unified Codex toolkit for the [pi coding agent](https://pi.dev), combining
`@tian.zuo/pi-apply-patch` and `@tian.zuo/pi-compact` into a single package:

1. **Codex-style `apply_patch` editor**: overrides Pi's built-in `edit` tool with a single `patch` argument supporting multi-file add, update, move, and delete hunks with 4-level fuzzy matching and line-ending preservation.
2. **GPT-6 Luna compaction**: intercepts `/compact` and automatic compaction — using remote opaque checkpoints for legacy `openai-codex` sessions and Pi's native text summarizer on a configurable model (default `gpt-6-luna`) for OpenAI ChatGPT OAuth sessions.

## Install

```bash
pi install npm:@tian.zuo/pi-codex-kit
```

Try it for one session:

```bash
pi -e npm:@tian.zuo/pi-codex-kit
```

If you previously installed `@tian.zuo/pi-apply-patch` or `@tian.zuo/pi-compact`, remove them before installing `@tian.zuo/pi-codex-kit`:

```bash
pi remove npm:@tian.zuo/pi-apply-patch
pi remove npm:@tian.zuo/pi-compact
```

Existing opaque checkpoints (`pi-codex-remote-compaction`) and `~/.pi/agent/pi-compact.json` settings remain compatible.

## Feature toggles & settings

- Disable `apply_patch` only: `PI_CODEX_KIT_DISABLE_APPLY_PATCH=1` (or legacy `PI_APPLY_PATCH_DISABLE=1`)
- Disable compaction hooks only: `PI_CODEX_KIT_DISABLE_COMPACT=1`
- Compaction settings live in `~/.pi/agent/pi-codex-kit.json` (falling back to `~/.pi/agent/pi-compact.json` when absent):

```json
{
  "enabled": true,
  "protocol": "auto",
  "compactionModel": "gpt-6-luna",
  "requestTimeoutMs": 300000,
  "maxRetries": 2,
  "replacementTokenBudget": 64000,
  "notifyOnFallback": true,
  "allowLossyNativeFallback": false
}
```

See [docs/auth-and-cache.md](./docs/auth-and-cache.md) for authentication and prompt-cache behavior.

## Development

```bash
pnpm --filter @tian.zuo/pi-codex-kit run check
pnpm --filter @tian.zuo/pi-codex-kit test
pi -e ./packages/pi-codex-kit
```

## Attribution

See [NOTICES.md](./NOTICES.md).
