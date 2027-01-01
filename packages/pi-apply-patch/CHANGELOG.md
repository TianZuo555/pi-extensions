# @tian.zuo/pi-apply-patch

## 0.2.1

### Patch Changes

- [#267](https://github.com/TianZuo555/pi-extensions/pull/267) [`1d351ea`](https://github.com/TianZuo555/pi-extensions/commit/1d351ea4c20f054d2aa2107973a497d74a7cdbbe) Thanks [@TianZuo555](https://github.com/TianZuo555)! - Fix `@@ <context>` + `*** End of File` matching on normal updates, case-sensitive filesystem detection, moves involving hard links or symlink aliases, and batch-level mutation locking. Also trim extra spaces in file headers, unwrap Markdown code fences, reject chunks after `*** End of File`, and document `*** Move to:` in prompt guidelines.

## 0.2.0

### Minor Changes

- [#253](https://github.com/TianZuo555/pi-extensions/pull/253) [`ec3f92b`](https://github.com/TianZuo555/pi-extensions/commit/ec3f92b904f773bcf23b00eeeda6511d39cf0453) Thanks [@TianZuo555](https://github.com/TianZuo555)! - Add a Codex-style `apply_patch` implementation that overrides pi's built-in `edit` tool and supports multi-file Add, Delete, Update, and Move patches.
