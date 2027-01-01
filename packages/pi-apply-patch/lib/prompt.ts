/** Model-facing text for the Codex-style patch editor. */

export const APPLY_PATCH_TOOL_DESCRIPTION =
  "Edit files with Codex's apply_patch format. Pass one patch string containing one or more file operations.";

export const APPLY_PATCH_PROMPT_SNIPPET =
  "Edit files with Codex's apply_patch format in one patch string";

export const APPLY_PATCH_PROMPT_GUIDELINES = [
  "Use the edit tool with a single patch string. Do not send oldText/newText JSON fields.",
  "Start with `*** Begin Patch` and end with `*** End Patch`.",
  "Use `*** Add File: <path>` with `+` on every new line, `*** Delete File: <path>`, or `*** Update File: <path>` (optionally followed by `*** Move to: <path>`).",
  "For updates, use `@@` or `@@ <context>`, then prefix context lines with a space, removed lines with `-`, and added lines with `+`.",
  "Put related changes in one patch. Re-read the file after an apply_patch error before retrying.",
];

export const APPLY_PATCH_PARAMETER_DESCRIPTION =
  "Complete Codex patch text. Use the *** Begin Patch / *** End Patch envelope and file operation headers. Do not wrap it in a Markdown code fence.";
