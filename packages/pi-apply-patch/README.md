# pi-apply-patch

A Codex-style `apply_patch` editor for the [pi coding agent](https://pi.dev).

The extension overrides pi's built-in `edit` tool. The model sees one `edit`
tool whose only argument is a `patch` string. The patch uses the format from
OpenAI Codex CLI's current `apply_patch` tool.

## Install

```bash
pi install npm:@tian.zuo/pi-apply-patch
```

Try it for one session:

```bash
pi -e npm:@tian.zuo/pi-apply-patch
```

Pi's built-in editor is available again when the extension is disabled or
removed. For the local checkout:

```bash
PI_APPLY_PATCH_DISABLE=1 pi
```

## Format

Pi sends the patch as a JSON tool argument because the current Pi extension API
registers JSON-schema tools. The value of `patch` is the freeform Codex patch
body:

```text
*** Begin Patch
*** Add File: notes.txt
+hello
*** Update File: src/main.ts
@@ function greet()
-  return "hi";
+  return "hello";
*** Delete File: old.txt
*** End Patch
```

Use ` ` context lines, `-` removed lines, and `+` added lines in update
hunks. An update can use `@@ <context>` to locate the following lines. A file
can be renamed with `*** Move to: <path>` immediately after its update header.
Multiple files can be changed in one patch.

## Matching behavior

This follows the current Codex `apply_patch` matcher in this order:

1. Exact line sequence
2. Trailing-whitespace-insensitive sequence
3. Leading and trailing whitespace-insensitive sequence
4. Common Unicode punctuation normalization

Context markers narrow the search, and later chunks continue after earlier
chunks. New lines keep the first line-ending style found in the file. Existing
line endings on context lines stay unchanged. The complete patch is parsed and
matched before any file is written.

Add operations create missing parent directories. Add operations can replace an
existing regular file, like Codex. Delete operations require an existing regular
file. Move operations update the source before writing the destination and
remove the source after the destination write succeeds.

## Disable

```bash
PI_APPLY_PATCH_DISABLE=1 pi
```

## Development

```bash
pnpm --filter @tian.zuo/pi-apply-patch run check
pnpm --filter @tian.zuo/pi-apply-patch test
pi -e ./packages/pi-apply-patch
```

## Attribution

The parser and matching behavior are an independent TypeScript implementation
of the public behavior in OpenAI Codex CLI's `codex-rs/apply-patch` crate. See
[NOTICES.md](./NOTICES.md).
