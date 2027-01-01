---
"@tian.zuo/pi-apply-patch": patch
---

Fix `@@ <context>` + `*** End of File` matching on normal updates, case-sensitive filesystem detection, moves involving hard links or symlink aliases, and batch-level mutation locking. Also trim extra spaces in file headers, unwrap Markdown code fences, reject chunks after `*** End of File`, and document `*** Move to:` in prompt guidelines.
