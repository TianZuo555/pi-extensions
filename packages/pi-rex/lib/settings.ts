// Read the pi settings in the `rex` section.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Names of the on/off switches in the `rex` settings section. */
export type RexSwitch = "autoName" | "resume" | "worktreeSync";

function rexSettings(pi: ExtensionAPI): Record<string, unknown> | undefined {
  const rex = (pi.getSettings() as { rex?: unknown }).rex;
  if (typeof rex !== "object" || rex === null) return undefined;
  return rex as Record<string, unknown>;
}

/** Only an explicit `false` turns a feature off. */
export function rexSetting(pi: ExtensionAPI, key: RexSwitch): boolean {
  return rexSettings(pi)?.[key] !== false;
}

/** The resume record holds one argument per line. */
export function rexResumeCommand(pi: ExtensionAPI): string | undefined {
  const command = rexSettings(pi)?.resumeCommand;
  if (typeof command === "string" && !/[\r\n\0]/.test(command)) {
    return command.trim() || undefined;
  }
  return undefined;
}

/**
 * Normalize one configured worktree sync path or glob to a safe repo-relative
 * POSIX pattern. Rejects absolute paths, parent traversals, and `.git`.
 */
export function normalizeWorktreeSyncPattern(raw: string): string | undefined {
  if (/[\r\n\0]/.test(raw)) return undefined;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) return undefined;
  let stripped = trimmed;
  while (stripped.startsWith("./")) stripped = stripped.slice(2);
  stripped = stripped.replace(/\/+$/, "");
  if (!stripped) return undefined;
  const segments = stripped.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === ".." || segment === ".git",
    )
  ) {
    return undefined;
  }
  return stripped;
}

/** Extra repo-relative paths or globs to copy from the main worktree. */
export function rexWorktreeSyncPaths(pi: ExtensionAPI): string[] {
  const raw = rexSettings(pi)?.worktreeSyncPaths;
  if (!Array.isArray(raw)) return [];
  const patterns: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const normalized = normalizeWorktreeSyncPattern(entry);
    if (normalized) patterns.push(normalized);
  }
  return patterns;
}
