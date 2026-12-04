// Copy ignored and untracked local files from the main git worktree into a
// linked worktree when pi starts inside Rex.
//
// `git worktree add` checks out tracked files only, so local files such as
// `.pi/` and `.env*` stay in the main checkout. This module fills in missing
// files on `session_start` without ever overwriting existing files in the
// linked worktree or resurrecting tracked files deleted on the worktree branch.

import {
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  type Dirent,
  type Stats,
} from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { REX_TIMEOUT_MS } from "./naming.ts";
import { parseWorktrees, type GitExec } from "./session-name.ts";
import { normalizeWorktreeSyncPattern, rexSetting, rexWorktreeSyncPaths } from "./settings.ts";

export interface LinkedWorktree {
  readonly mainRoot: string;
  readonly worktreeRoot: string;
}

export interface SyncWorktreeInput {
  readonly cwd: string;
  readonly exec: GitExec;
  readonly extraPaths?: readonly string[];
  readonly timeout?: number;
}

export interface WorktreeSyncResult {
  readonly mainRoot: string;
  readonly worktreeRoot: string;
  readonly copied: readonly string[];
}

interface CompiledPattern {
  readonly pattern: string;
  readonly isGlob: boolean;
  readonly regex?: RegExp;
  readonly prefix?: string;
}

function lstatSafe(filePath: string): Stats | undefined {
  try {
    return lstatSync(filePath);
  } catch {
    return undefined;
  }
}

function realPathSafe(targetPath: string): string {
  try {
    return realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function samePath(left: string, right: string): boolean {
  return path.relative(realPathSafe(left), realPathSafe(right)) === "";
}

/**
 * Fast filesystem pre-check: a linked git worktree has a `.git` file at its
 * root, while a main checkout has a `.git` directory. Returns false for main
 * checkouts and non-git directories so `session_start` spawns no git process.
 */
export function hasLinkedGitFile(cwd: string): boolean {
  let current = path.resolve(cwd);
  while (true) {
    const stat = lstatSafe(path.join(current, ".git"));
    if (stat) return stat.isFile();
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Resolve the main and current worktree roots when `cwd` is inside a linked
 * worktree of a non-bare repository. Returns undefined otherwise.
 */
export async function findLinkedWorktree(
  exec: GitExec,
  cwd: string,
  timeout = REX_TIMEOUT_MS,
): Promise<LinkedWorktree | undefined> {
  if (!hasLinkedGitFile(cwd)) return undefined;
  let output: string;
  try {
    const result = await exec("git", ["worktree", "list", "--porcelain"], { cwd, timeout });
    if (result.code !== 0) return undefined;
    output = result.stdout;
  } catch {
    return undefined;
  }

  const entries = parseWorktrees(output);
  const main = entries[0];
  if (!main || main.bare) return undefined;

  const realCwd = realPathSafe(cwd);
  let current: { readonly path: string; readonly realPath: string } | undefined;
  for (const entry of entries) {
    const realEntry = realPathSafe(entry.path);
    if (!isInside(realEntry, realCwd)) continue;
    // Pick the deepest worktree root when a linked worktree sits inside the main checkout.
    if (!current || realEntry.length > current.realPath.length) {
      current = { path: entry.path, realPath: realEntry };
    }
  }
  if (!current || samePath(main.path, current.path)) return undefined;
  return { mainRoot: main.path, worktreeRoot: current.path };
}

/** True for `.pi` at the repository root or inside any subdirectory. */
export function isDefaultPiPath(relativePath: string): boolean {
  return (
    relativePath === ".pi" ||
    relativePath.startsWith(".pi/") ||
    relativePath.endsWith("/.pi") ||
    relativePath.includes("/.pi/")
  );
}

/** True for `.env`, `.env.*`, `.envrc`, etc., at any depth. */
export function isDefaultEnvPath(relativePath: string): boolean {
  const base = path.posix.basename(relativePath);
  return base.startsWith(".env");
}

function hasGlobChars(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

/** Convert a repo-relative POSIX glob (`*`, `?`, `**`) to an anchored RegExp. */
export function globToRegExp(pattern: string): RegExp {
  let source = "^";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      source += "(?:[^/]+/)*";
      i += 3;
      continue;
    }
    if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      source += "(?:/.*)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("**", i)) {
      source += ".*";
      i += 2;
      continue;
    }
    const ch = pattern[i];
    if (ch === "*") {
      source += "[^/]*";
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch !== undefined) {
      source += ch.replace(/[.+^$()|[\]{}\\]/g, "\\$&");
    }
    i += 1;
  }
  source += "$";
  return new RegExp(source);
}

function literalDirPrefix(pattern: string): string | undefined {
  const segments = pattern.split("/");
  const literal: string[] = [];
  for (const segment of segments) {
    if (hasGlobChars(segment)) break;
    literal.push(segment);
  }
  return literal.length > 0 ? literal.join("/") : undefined;
}

function compileExtraPatterns(extraPaths: readonly string[]): CompiledPattern[] {
  const compiled: CompiledPattern[] = [];
  for (const raw of extraPaths) {
    const pattern = normalizeWorktreeSyncPattern(raw);
    if (!pattern) continue;
    if (hasGlobChars(pattern)) {
      compiled.push({
        pattern,
        isGlob: true,
        regex: globToRegExp(pattern),
        prefix: literalDirPrefix(pattern),
      });
    } else {
      compiled.push({ pattern, isGlob: false });
    }
  }
  return compiled;
}

function matchesCompiled(candidate: string, rule: CompiledPattern): boolean {
  if (!rule.isGlob) {
    return candidate === rule.pattern || candidate.startsWith(`${rule.pattern}/`);
  }
  const regex = rule.regex;
  if (!regex) return false;
  if (regex.test(candidate)) return true;
  let slash = candidate.lastIndexOf("/");
  while (slash > 0) {
    if (regex.test(candidate.slice(0, slash))) return true;
    slash = candidate.lastIndexOf("/", slash - 1);
  }
  return false;
}

function isUnderAnyDir(candidate: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.has(candidate)) return true;
  let slash = candidate.lastIndexOf("/");
  while (slash > 0) {
    if (dirs.has(candidate.slice(0, slash))) return true;
    slash = candidate.lastIndexOf("/", slash - 1);
  }
  return false;
}

function parseNulList(stdout: string): string[] {
  if (!stdout) return [];
  return stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replace(/\\/g, "/"));
}

function readdirSafe(dirPath: string): Dirent[] | undefined {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

function walkRelativePaths(root: string, startRel: string, acc: string[] = []): string[] {
  const abs = path.join(root, ...startRel.split("/"));
  const stat = lstatSafe(abs);
  if (!stat) return acc;
  acc.push(startRel);
  if (!stat.isDirectory()) return acc;
  const entries = readdirSafe(abs);
  if (!entries) return acc;
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    walkRelativePaths(root, `${startRel}/${entry.name}`, acc);
  }
  return acc;
}

function copyEntryIfMissing(
  mainRoot: string,
  worktreeRoot: string,
  relativePath: string,
  filesOnly: boolean,
  copied: string[],
): void {
  const segments = relativePath.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === ".." || segment === ".git",
    )
  ) {
    return;
  }
  const src = path.join(mainRoot, ...segments);
  const dst = path.join(worktreeRoot, ...segments);
  if (!isInside(mainRoot, src) || !isInside(worktreeRoot, dst)) return;

  const srcStat = lstatSafe(src);
  if (!srcStat) return;

  if (srcStat.isSymbolicLink()) {
    if (lstatSafe(dst)) return;
    try {
      mkdirSync(path.dirname(dst), { recursive: true });
      symlinkSync(readlinkSync(src), dst);
      copied.push(relativePath);
    } catch {
      // Best-effort copy: ignore symlink permission errors or concurrent creation.
    }
    return;
  }

  if (srcStat.isFile()) {
    if (lstatSafe(dst)) return;
    try {
      mkdirSync(path.dirname(dst), { recursive: true });
      // COPYFILE_EXCL ensures concurrent starts never overwrite an existing file.
      copyFileSync(src, dst, fsConstants.COPYFILE_EXCL);
      copied.push(relativePath);
    } catch {
      // Ignore EEXIST races or unreadable source files so startup never fails.
    }
    return;
  }

  if (srcStat.isDirectory()) {
    // `.env*` default rule skips directories so a `.env/` virtualenv is never copied.
    if (filesOnly) return;
    const dstStat = lstatSafe(dst);
    if (dstStat && !dstStat.isDirectory()) return;
    const entries = readdirSafe(src);
    if (!entries) return;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      copyEntryIfMissing(mainRoot, worktreeRoot, `${relativePath}/${entry.name}`, false, copied);
    }
  }
}

/**
 * Copy missing `.pi`, `.env*`, and configured extra local files from the main
 * worktree into the current linked worktree.
 */
export async function syncWorktreeFiles(
  input: SyncWorktreeInput,
): Promise<WorktreeSyncResult | undefined> {
  const timeout = input.timeout ?? REX_TIMEOUT_MS;
  const worktree = await findLinkedWorktree(input.exec, input.cwd, timeout);
  if (!worktree) return undefined;

  const { mainRoot, worktreeRoot } = worktree;
  const gitOptions = { cwd: mainRoot, timeout };

  // Query ignored (with `--directory` so huge ignored folders like node_modules
  // are never descended) and untracked entries from the main worktree. Because
  // both queries use `--others`, git-tracked files are never resurrected.
  let ignoredRaw: string[];
  let untrackedRaw: string[];
  try {
    const [ignoredResult, untrackedResult] = await Promise.all([
      input.exec(
        "git",
        [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
          "-z",
        ],
        gitOptions,
      ),
      input.exec("git", ["ls-files", "--others", "--exclude-standard", "-z"], gitOptions),
    ]);
    ignoredRaw = ignoredResult.code === 0 ? parseNulList(ignoredResult.stdout) : [];
    untrackedRaw = untrackedResult.code === 0 ? parseNulList(untrackedResult.stdout) : [];
  } catch {
    return { mainRoot, worktreeRoot, copied: [] };
  }

  const ignoredDirs = new Set<string>();
  const candidates = new Set<string>();
  for (const entry of ignoredRaw) {
    if (entry.endsWith("/")) {
      const clean = entry.replace(/\/+$/, "");
      if (clean) {
        ignoredDirs.add(clean);
        candidates.add(clean);
      }
    } else {
      candidates.add(entry);
    }
  }
  for (const entry of untrackedRaw) {
    candidates.add(entry.replace(/\/+$/, ""));
  }

  const extraRules = compileExtraPatterns(input.extraPaths ?? []);
  // Map of repo-relative path -> filesOnly. `false` wins over `true`.
  const targets = new Map<string, boolean>();
  const addTarget = (relPath: string, filesOnly: boolean): void => {
    const prev = targets.get(relPath);
    if (prev === undefined || (prev && !filesOnly)) {
      targets.set(relPath, filesOnly);
    }
  };

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isDefaultPiPath(candidate)) {
      addTarget(candidate, false);
      continue;
    }
    if (extraRules.some((rule) => matchesCompiled(candidate, rule))) {
      addTarget(candidate, false);
      continue;
    }
    if (isDefaultEnvPath(candidate)) {
      addTarget(candidate, true);
    }
  }

  // Handle explicit `extraPaths` that point inside a collapsed ignored directory
  // (for example `config/local.json` or `config/*.env` when `config/` is ignored).
  // Git only collapses directories that hold zero tracked files, so every entry
  // inside them is guaranteed untracked/ignored.
  for (const rule of extraRules) {
    if (!rule.isGlob) {
      if (isUnderAnyDir(rule.pattern, ignoredDirs)) {
        addTarget(rule.pattern, false);
      }
    } else if (rule.prefix && isUnderAnyDir(rule.prefix, ignoredDirs)) {
      for (const relPath of walkRelativePaths(mainRoot, rule.prefix)) {
        if (matchesCompiled(relPath, rule)) {
          addTarget(relPath, false);
        }
      }
    }
  }

  const copied: string[] = [];
  const sortedTargets = [...targets.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [relativePath, filesOnly] of sortedTargets) {
    copyEntryIfMissing(mainRoot, worktreeRoot, relativePath, filesOnly, copied);
  }
  return { mainRoot, worktreeRoot, copied };
}

function formatSyncNotice(copied: readonly string[]): string {
  const preview = copied.slice(0, 3).join(", ");
  const rest = copied.length > 3 ? ` (+${copied.length - 3} more)` : "";
  return `pi-rex: synced ${copied.length} worktree file${copied.length === 1 ? "" : "s"} (${preview}${rest})`;
}

/** Sync missing local worktree files on `session_start` inside Rex. */
export function registerWorktreeSync(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    if (!(process.env.REX_SESSION || process.env.REX_BLOCK)) return;
    if (!rexSetting(pi, "worktreeSync")) return;
    const result = await syncWorktreeFiles({
      cwd: ctx.cwd,
      extraPaths: rexWorktreeSyncPaths(pi),
      exec: async (command, args, options) => {
        const res = await pi.exec(command, args, options);
        return { code: res.code, stdout: res.stdout };
      },
    });
    if (result && result.copied.length > 0) {
      ctx.ui.notify(formatSyncNotice(result.copied), "info");
    }
  });
}
