---
"@tian.zuo/pi-devin-acp": minor
---

Add `PI_DEVIN_HEADLESS_API` mode for stateless single-pass operation behind OpenAI-compatible proxies and agent harnesses. When enabled, each devin turn collapses into one self-contained pass: tool executions are narrated as inline text instead of display-only replay tool calls (fixing corrupted `tool_calls` responses for single-pass consumers), and the session binding is dropped at turn end so every request starts a fresh ACP session with pi context bootstrapped into it (fixing cross-request contamination when many stateless clients share one pi process). Interactive pi behavior is unchanged when the flag is off. Closes #239, closes #240.

Also adds opt-in chain continuity (`PI_DEVIN_CONTINUITY=chain`): instead of dropping the binding after every turn, the provider records hash(full client messages + the exact assistant reply returned) and reuses the devin session when the next request's history provably extends it — recovering server-side continuity economics (delta-only prompts) for well-behaved OpenAI clients without any protocol extensions. Edited or branched history, new conversations, and uncertain bindings all fall back to fresh bootstrapped sessions, which is always correct. Headless turns now serialize through a promise chain, fixing turn supersession/corruption when concurrent requests share the single-binding runtime.
