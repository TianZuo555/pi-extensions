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
  readonly regex?: RegExp;
  readonly prefix?: string;
  readonly maxDepth?: number;
}

type SyncMode = "pi" | "env" | "explicit";

interface CopyContext extends LinkedWorktree {
  readonly tracked: ReadonlySet<string>;
  readonly trackedParents: ReadonlySet<string>;
  readonly pathKey: (relativePath: string) => string;
  readonly copied: string[];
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
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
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
        regex: globToRegExp(pattern),
        prefix: literalDirPrefix(pattern),
        maxDepth: pattern.includes("**") ? undefined : pattern.split("/").length,
      });
    } else {
      compiled.push({ pattern });
    }
  }
  return compiled;
}

function matchesCompiled(candidate: string, rule: CompiledPattern): boolean {
  const { regex } = rule;
  if (!regex) {
    return candidate === rule.pattern || candidate.startsWith(`${rule.pattern}/`);
  }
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
  return stdout.split("\0").filter((entry) => entry.length > 0);
}

function readdirSafe(dirPath: string): Dirent[] | undefined {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

function safeSegments(relativePath: string): string[] | undefined {
  const segments = relativePath.split("/");
  const invalid = segments.some(
    (segment) =>
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.toLowerCase() === ".git" ||
      (process.platform === "win32" && /[\\:]/.test(segment)),
  );
  return invalid ? undefined : segments;
}

// Roots are canonical. Check each existing component before using it as a
// parent. lstat also rejects dangling symlinks and Windows directory junctions.
function hasSafeParents(root: string, segments: readonly string[], create = false): boolean {
  try {
    let parent = root;
    for (const segment of segments) {
      const next = path.join(parent, segment);
      let stat = lstatSync(next, { throwIfNoEntry: false });
      if (!stat && create) {
        if (!isInside(root, realpathSync.native(parent))) return false;
        try {
          mkdirSync(next);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        stat = lstatSync(next, { throwIfNoEntry: false });
      }
      if (!stat?.isDirectory()) return false;
      parent = next;
    }
    return isInside(root, realpathSync.native(parent));
  } catch {
    return false;
  }
}

function* walkGlobTargets(
  root: string,
  relativePath: string,
  rule: CompiledPattern,
): Generator<string> {
  const segments = safeSegments(relativePath);
  if (!segments) return;
  const matches = matchesCompiled(relativePath, rule);
  if (!matches && rule.maxDepth !== undefined && segments.length >= rule.maxDepth) return;
  if (!hasSafeParents(root, segments.slice(0, -1))) return;
  const source = path.join(root, ...segments);
  const stat = lstatSafe(source);
  if (!stat) return;
  if (matches) {
    yield relativePath;
    return; // Copying the matched directory will visit its children.
  }
  if (!stat.isDirectory()) return;
  for (const entry of readdirSafe(source) ?? []) {
    yield* walkGlobTargets(root, `${relativePath}/${entry.name}`, rule);
  }
}

function copyEntryIfMissing(context: CopyContext, relativePath: string, mode: SyncMode): void {
  const { mainRoot, worktreeRoot, tracked, trackedParents, pathKey, copied } = context;
  const key = pathKey(relativePath);
  if (isUnderAnyDir(key, tracked)) return;

  const segments = safeSegments(relativePath);
  if (!segments) return;
  const parents = segments.slice(0, -1);
  if (mode !== "explicit" && pathKey(parents.join("/")).split("/").includes("node_modules")) return;
  if (!hasSafeParents(mainRoot, parents)) return;

  const src = path.join(mainRoot, ...segments);
  const srcStat = lstatSafe(src);
  if (!srcStat) return;

  const dst = path.join(worktreeRoot, ...segments);
  if (srcStat.isDirectory()) {
    if (mode === "env") return;
    if (mode === "pi" && pathKey(path.posix.basename(relativePath)) === "node_modules") return;
    const dstStat = lstatSafe(dst);
    if (dstStat && !dstStat.isDirectory()) return;
    const entries = readdirSafe(src);
    if (!entries) return;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      copyEntryIfMissing(context, `${relativePath}/${entry.name}`, mode);
    }
    return;
  }

  const isLink = srcStat.isSymbolicLink();
  if (!isLink && !srcStat.isFile()) return;
  if (trackedParents.has(key) || !hasSafeParents(worktreeRoot, parents, true)) return;
  if (lstatSafe(dst)) return;

  try {
    if (isLink) {
      symlinkSync(readlinkSync(src), dst);
    } else {
      // COPYFILE_EXCL ensures concurrent starts never overwrite an existing file.
      copyFileSync(src, dst, fsConstants.COPYFILE_EXCL);
    }
    copied.push(relativePath);
  } catch {
    // Ignore concurrent creation and unreadable source files during startup.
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
  const destinationOptions = { cwd: worktreeRoot, timeout };
  const copied: string[] = [];
  const result = { mainRoot, worktreeRoot, copied };

  const extraRules = compileExtraPatterns(input.extraPaths ?? []);
  // Without --exclude-standard, --others includes both ignored and untracked files.
  // Ask Git for individual defaults so an ignored ancestor cannot hide a match.
  const listFiles = async (args: string[]): Promise<string[]> => {
    const entries = await input.exec("git", ["ls-files", "--others", "-z", ...args], gitOptions);
    return entries.code === 0 ? parseNulList(entries.stdout) : [];
  };
  let defaults: string[];
  let ignoredRaw: string[];
  let untrackedRaw: string[];
  let context: CopyContext;
  try {
    const [defaultFiles, ignored, untracked, trackedResult, stagedDeletions, pathConfig] =
      await Promise.all([
        listFiles([
          "--exclude=node_modules/",
          "--exclude=.env*/",
          "--",
          ":(glob)**/.env*",
          ":(glob)**/.pi",
          ":(glob)**/.pi/**",
        ]),
        // Explicit rules can include dependencies. Keep ignored directories collapsed
        // here so a custom glob only expands directories it can match.
        extraRules.length
          ? listFiles(["--ignored", "--exclude-standard", "--directory", "--no-empty-directory"])
          : [],
        extraRules.length ? listFiles(["--exclude-standard"]) : [],
        input.exec("git", ["ls-files", "--cached", "-z"], destinationOptions),
        input.exec(
          "git",
          ["diff", "--cached", "--no-renames", "--diff-filter=D", "--name-only", "-z"],
          destinationOptions,
        ),
        input.exec(
          "git",
          ["config", "--type=bool", "--get-regexp", "^core\\.(ignorecase|precomposeunicode)$"],
          destinationOptions,
        ),
      ]);
    if (trackedResult.code !== 0 || stagedDeletions.code !== 0 || pathConfig.code > 1)
      return result;
    defaults = defaultFiles;
    ignoredRaw = ignored;
    untrackedRaw = untracked;

    const config = pathConfig.stdout.split(/\r?\n/);
    const ignoreCase = config.includes("core.ignorecase true");
    const precompose = config.includes("core.precomposeunicode true");
    const pathKey = (relativePath: string): string => {
      const normalized = precompose ? relativePath.normalize("NFC") : relativePath;
      return ignoreCase ? normalized.toLowerCase() : normalized;
    };
    const tracked = new Set(
      [...parseNulList(trackedResult.stdout), ...parseNulList(stagedDeletions.stdout)].map(pathKey),
    );
    // A local file must not take the place of a missing tracked directory path.
    const trackedParents = new Set<string>();
    for (const file of tracked) {
      let parent = path.posix.dirname(file);
      while (parent !== "." && !trackedParents.has(parent)) {
        trackedParents.add(parent);
        parent = path.posix.dirname(parent);
      }
    }
    context = {
      mainRoot: realpathSync.native(mainRoot),
      worktreeRoot: realpathSync.native(worktreeRoot),
      tracked,
      trackedParents,
      pathKey,
      copied,
    };
  } catch {
    return result;
  }

  const ignoredDirs = new Set<string>();
  const candidates = new Set(defaults);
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

  const targets = new Map<string, SyncMode>();
  for (const candidate of candidates) {
    if (extraRules.some((rule) => matchesCompiled(candidate, rule))) {
      targets.set(candidate, "explicit");
    } else if (isDefaultPiPath(candidate)) {
      targets.set(candidate, "pi");
    } else if (isDefaultEnvPath(candidate)) {
      targets.set(candidate, "env");
    }
  }

  for (const rule of extraRules) {
    if (!rule.regex) {
      if (isUnderAnyDir(rule.pattern, ignoredDirs)) targets.set(rule.pattern, "explicit");
      continue;
    }
    for (const directory of ignoredDirs) {
      if (matchesCompiled(directory, rule)) continue;
      const { prefix } = rule;
      // Start at the deeper path when the ignored directory and prefix overlap.
      // A leading wildcard can match inside any collapsed ignored directory.
      let start = directory;
      if (prefix?.startsWith(`${directory}/`)) {
        start = prefix;
      } else if (prefix && !directory.startsWith(`${prefix}/`) && directory !== prefix) {
        continue;
      }
      for (const relativePath of walkGlobTargets(context.mainRoot, start, rule)) {
        targets.set(relativePath, "explicit");
      }
    }
  }

  const sortedTargets = [...targets.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [relativePath, mode] of sortedTargets) {
    copyEntryIfMissing(context, relativePath, mode);
  }
  return result;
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
