import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { promisify } from "node:util";
import rexExtension from "../index.ts";
import { parseWorktrees, type GitExec } from "../lib/session-name.ts";
import { normalizeWorktreeSyncPattern } from "../lib/settings.ts";
import {
  findLinkedWorktree,
  globToRegExp,
  hasLinkedGitFile,
  isDefaultEnvPath,
  isDefaultPiPath,
  syncWorktreeFiles,
} from "../lib/worktree-sync.ts";

const execFileAsync = promisify(execFile);
const posix = { skip: process.platform === "win32" };

const realGitExec: GitExec = async (command, args, options) => {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: options.cwd,
      timeout: options.timeout,
      encoding: "utf8",
    });
    return { code: 0, stdout };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
    };
  }
};

function gitSync(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
}

function write(filePath: string, content = ""): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function createRepoWithWorktree(t: { after: (fn: () => void) => void }): {
  base: string;
  main: string;
  worktree: string;
} {
  const base = mkdtempSync(path.join(os.tmpdir(), "pi-rex-wt-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, "repo");
  const worktree = path.join(base, "repo-feat");
  mkdirSync(main, { recursive: true });
  gitSync(main, ["init", "-q"]);
  write(path.join(main, ".gitignore"), "node_modules/\n.pi/\n.env\n.env.*\n.envrc\nconfig/\n");
  write(path.join(main, "README.md"), "# repo\n");
  write(path.join(main, "apps/web/index.ts"), "export const ok = true;\n");
  gitSync(main, ["add", "."]);
  gitSync(main, ["commit", "-q", "-m", "initial"]);
  gitSync(main, ["worktree", "add", "-q", "-b", "feat/test", worktree]);
  return { base, main, worktree };
}

beforeEach(() => {
  delete process.env.REX_SESSION;
  delete process.env.REX_BLOCK;
});

test("parseWorktrees records bare repositories", () => {
  const bareList = `worktree /repo.git\nbare\n\nworktree /repo-wt\nHEAD 1111111\nbranch refs/heads/main\n`;
  assert.deepEqual(parseWorktrees(bareList), [
    { path: "/repo.git", head: "", bare: true },
    { path: "/repo-wt", head: "1111111", branch: "refs/heads/main" },
  ]);
});

test("normalizeWorktreeSyncPattern accepts safe relative paths and rejects unsafe ones", () => {
  assert.equal(normalizeWorktreeSyncPattern(" .dev.vars "), ".dev.vars");
  assert.equal(normalizeWorktreeSyncPattern("./config/local.json"), "config/local.json");
  assert.equal(normalizeWorktreeSyncPattern("secrets/"), "secrets");
  assert.equal(normalizeWorktreeSyncPattern("apps\\web\\.dev.vars"), "apps/web/.dev.vars");
  assert.equal(normalizeWorktreeSyncPattern(""), undefined);
  assert.equal(normalizeWorktreeSyncPattern("/etc/passwd"), undefined);
  assert.equal(normalizeWorktreeSyncPattern("C:\\secret.txt"), undefined);
  assert.equal(normalizeWorktreeSyncPattern("../outside"), undefined);
  assert.equal(normalizeWorktreeSyncPattern("a/../b"), undefined);
  assert.equal(normalizeWorktreeSyncPattern(".git/config"), undefined);
  assert.equal(normalizeWorktreeSyncPattern("bad\npath"), undefined);
});

test("default path predicates and globToRegExp match expected patterns", () => {
  assert.equal(isDefaultPiPath(".pi"), true);
  assert.equal(isDefaultPiPath(".pi/settings.json"), true);
  assert.equal(isDefaultPiPath("packages/app/.pi/local.json"), true);
  assert.equal(isDefaultPiPath(".pi-backup/file"), false);

  assert.equal(isDefaultEnvPath(".env"), true);
  assert.equal(isDefaultEnvPath(".env.local"), true);
  assert.equal(isDefaultEnvPath(".envrc"), true);
  assert.equal(isDefaultEnvPath("apps/web/.env.development.local"), true);
  assert.equal(isDefaultEnvPath("apps/web/env.ts"), false);

  const nested = globToRegExp("config/*.local.json");
  assert.equal(nested.test("config/a.local.json"), true);
  assert.equal(nested.test("config/sub/a.local.json"), false);

  const deep = globToRegExp("**/*.local.json");
  assert.equal(deep.test("a.local.json"), true);
  assert.equal(deep.test("a/b/c.local.json"), true);
});

test("syncs ignored and untracked .pi and .env* files from main to linked worktree", async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);

  // Ignored `.pi` tree
  write(path.join(main, ".pi/settings.json"), '{"model":"test"}\n');
  write(path.join(main, ".pi/skills/local/SKILL.md"), "# local skill\n");
  write(path.join(main, ".pi/extensions/node_modules/pkg/index.js"), "dependency\n");
  // Ignored root and monorepo `.env*` files
  write(path.join(main, ".env"), "ROOT=1\n");
  write(path.join(main, ".env.local"), "SECRET=abc\n");
  write(path.join(main, ".envrc"), "use flake\n");
  write(path.join(main, "apps/web/.env.local"), "WEB=1\n");
  // Untracked `.env*` style file (not in .gitignore: `.envrc.local` matches `.env*`, add untracked `.env-custom`)
  write(path.join(main, ".env-custom"), "CUSTOM=1\n");
  // Ignored `.env` inside `node_modules` must NOT be copied
  write(path.join(main, "node_modules/pkg/.env"), "SHOULD_SKIP=1\n");
  // Python virtualenv-style `.env.venv/` directory must NOT be copied by default `.env*` rule
  write(path.join(main, ".env.venv/bin/python"), "venv\n");

  const result = await syncWorktreeFiles({ cwd: worktree, exec: realGitExec });
  assert.ok(result);
  assert.deepEqual(result.copied, [
    ".env",
    ".env-custom",
    ".env.local",
    ".envrc",
    ".pi/settings.json",
    ".pi/skills/local/SKILL.md",
    "apps/web/.env.local",
  ]);
  assert.equal(
    readFileSync(path.join(worktree, ".pi/settings.json"), "utf8"),
    '{"model":"test"}\n',
  );
  assert.equal(
    readFileSync(path.join(worktree, ".pi/skills/local/SKILL.md"), "utf8"),
    "# local skill\n",
  );
  assert.equal(readFileSync(path.join(worktree, ".env.local"), "utf8"), "SECRET=abc\n");
  assert.equal(readFileSync(path.join(worktree, "apps/web/.env.local"), "utf8"), "WEB=1\n");
  assert.equal(existsSync(path.join(worktree, "node_modules/pkg/.env")), false);
  assert.equal(existsSync(path.join(worktree, ".pi/extensions/node_modules")), false);
  assert.equal(existsSync(path.join(worktree, ".env.venv")), false);

  const explicit = await syncWorktreeFiles({
    cwd: worktree,
    exec: realGitExec,
    extraPaths: [".pi/extensions/node_modules/pkg/index.js"],
  });
  assert.deepEqual(explicit?.copied, [".pi/extensions/node_modules/pkg/index.js"]);
});

test("finds default files inside collapsed ignored directories without copying siblings", async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);
  write(path.join(main, "config/.env.local"), "LOCAL=1\n");
  write(path.join(main, "config/.pi/settings.json"), "{}\n");
  write(path.join(main, "config/app/.pi/skills/test/SKILL.md"), "# skill\n");
  write(path.join(main, "config/app/.envrc"), "main\n");
  write(path.join(worktree, "config/app/.envrc"), "worktree\n");
  write(path.join(main, "config/other.json"));
  write(path.join(main, "config/node_modules/pkg/.env"));
  write(path.join(main, "config/.pi/node_modules/pkg/index.js"));
  write(path.join(main, "config/.env.venv/bin/python"));

  const result = await syncWorktreeFiles({ cwd: worktree, exec: realGitExec });
  assert.deepEqual(result?.copied, [
    "config/.env.local",
    "config/.pi/settings.json",
    "config/app/.pi/skills/test/SKILL.md",
  ]);
  assert.equal(readFileSync(path.join(worktree, "config/.env.local"), "utf8"), "LOCAL=1\n");
  assert.equal(readFileSync(path.join(worktree, "config/app/.envrc"), "utf8"), "worktree\n");

  write(path.join(main, "config/app/.env.test"), "TEST=1\n");
  const extra = await syncWorktreeFiles({
    cwd: worktree,
    exec: realGitExec,
    extraPaths: ["config/*.json", "config/node_modules/pkg/.env"],
  });
  assert.deepEqual(extra?.copied, [
    "config/app/.env.test",
    "config/node_modules/pkg/.env",
    "config/other.json",
  ]);
});

test("never overwrites existing files in the linked worktree and merges partially tracked .pi", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "pi-rex-merge-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, "repo");
  const worktree = path.join(base, "repo-wt");
  mkdirSync(main, { recursive: true });
  gitSync(main, ["init", "-q"]);
  write(path.join(main, ".gitignore"), ".pi/local.json\n.env.local\n");
  write(path.join(main, ".pi/tracked.json"), '{"tracked":true}\n');
  gitSync(main, ["add", "."]);
  gitSync(main, ["commit", "-q", "-m", "initial"]);
  gitSync(main, ["worktree", "add", "-q", "-b", "feat/merge", worktree]);

  // Local files in main
  write(path.join(main, ".pi/local.json"), '{"from":"main"}\n');
  write(path.join(main, ".pi/notes.md"), "from main\n");
  write(path.join(main, ".env.local"), "MAIN_SECRET=1\n");
  // Existing file already modified in worktree must win
  write(path.join(worktree, ".env.local"), "WORKTREE_SECRET=2\n");
  write(path.join(worktree, ".pi/tracked.json"), '{"tracked":"edited-in-wt"}\n');

  const result = await syncWorktreeFiles({ cwd: worktree, exec: realGitExec });
  assert.ok(result);
  assert.deepEqual(result.copied, [".pi/local.json", ".pi/notes.md"]);
  assert.equal(readFileSync(path.join(worktree, ".env.local"), "utf8"), "WORKTREE_SECRET=2\n");
  assert.equal(
    readFileSync(path.join(worktree, ".pi/tracked.json"), "utf8"),
    '{"tracked":"edited-in-wt"}\n',
  );
  assert.equal(readFileSync(path.join(worktree, ".pi/local.json"), "utf8"), '{"from":"main"}\n');
  assert.equal(readFileSync(path.join(worktree, ".pi/notes.md"), "utf8"), "from main\n");
});

test("never resurrects a git-tracked file deleted on the linked worktree branch", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "pi-rex-deleted-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, "repo");
  const worktree = path.join(base, "repo-wt");
  mkdirSync(main, { recursive: true });
  gitSync(main, ["init", "-q"]);
  write(path.join(main, ".env.example"), "EXAMPLE=1\n");
  gitSync(main, ["add", "."]);
  gitSync(main, ["commit", "-q", "-m", "initial"]);
  gitSync(main, ["worktree", "add", "-q", "-b", "feat/delete", worktree]);

  gitSync(worktree, ["rm", "-q", ".env.example"]);
  gitSync(worktree, ["commit", "-q", "-m", "remove example"]);

  const result = await syncWorktreeFiles({ cwd: worktree, exec: realGitExec });
  assert.ok(result);
  assert.deepEqual(result.copied, []);
  assert.equal(existsSync(path.join(worktree, ".env.example")), false);
});

test("preserves tracked destination paths when their working copies are deleted", async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);
  const deleted = [".env.local", ".env.staged", ".pi/settings.json", ".pi/staged.json"];
  for (const file of deleted) {
    write(path.join(main, file), "main config\n");
    write(path.join(worktree, file), "tracked config\n");
  }
  write(path.join(main, ".pi/local.json"), "local config\n");
  gitSync(worktree, ["add", "-f", ...deleted]);
  gitSync(worktree, ["commit", "-q", "-m", "track branch config"]);
  rmSync(path.join(worktree, ".env.local"));
  rmSync(path.join(worktree, ".pi/settings.json"));
  gitSync(worktree, ["rm", "-q", ".env.staged", ".pi/staged.json"]);
  const statusBefore = gitSync(worktree, ["status", "--porcelain"]);

  const result = await syncWorktreeFiles({ cwd: worktree, exec: realGitExec });
  assert.deepEqual(result?.copied, [".pi/local.json"]);
  assert.equal(gitSync(worktree, ["status", "--porcelain"]), statusBefore);
  for (const file of deleted) assert.equal(existsSync(path.join(worktree, file)), false);
});

test("skips sync when the destination index cannot be read", async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);
  write(path.join(main, ".env.local"), "local config\n");
  const exec: GitExec = (command, args, options) => {
    if (args[0] === "ls-files" && args.includes("--cached")) {
      return Promise.resolve({ code: 128, stdout: "" });
    }
    return realGitExec(command, args, options);
  };

  const result = await syncWorktreeFiles({ cwd: worktree, exec });
  assert.deepEqual(result?.copied, []);
  assert.equal(existsSync(path.join(worktree, ".env.local")), false);
});

test("copies configured extraPaths including files and globs inside ignored directories", async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);

  write(path.join(main, ".dev.vars"), "CF_VAR=1\n");
  write(path.join(main, "config/local.json"), '{"port":3000}\n');
  write(path.join(main, "config/staging.secret"), "STAGING=1\n");
  write(path.join(main, "config/ignored.txt"), "SKIP=1\n");
  write(path.join(main, "secrets/cert.pem"), "CERT\n");

  const result = await syncWorktreeFiles({
    cwd: worktree,
    exec: realGitExec,
    extraPaths: [".dev.vars", "config/local.json", "config/*.secret", "secrets/", "../escape"],
  });
  assert.ok(result);
  assert.deepEqual(result.copied, [
    ".dev.vars",
    "config/local.json",
    "config/staging.secret",
    "secrets/cert.pem",
  ]);
  assert.equal(existsSync(path.join(worktree, "config/ignored.txt")), false);
});

test("expands globs with no prefix or a prefix above a collapsed ignored directory", async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);
  write(path.join(main, "config/nested/a.local.json"), "local config\n");
  write(path.join(main, "apps/web/config/b.secret"), "web config\n");
  write(path.join(main, "config/unmatched.secret"), "unused config\n");

  const result = await syncWorktreeFiles({
    cwd: worktree,
    exec: realGitExec,
    extraPaths: ["**/*.local.json", "apps/**/*.secret"],
  });
  assert.deepEqual(result?.copied, ["apps/web/config/b.secret", "config/nested/a.local.json"]);
  assert.equal(existsSync(path.join(worktree, "config/unmatched.secret")), false);
});

test("copies only through real destination directories", posix, async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);
  write(path.join(main, "config/aliased/nested/local.json"), "local config\n");
  write(path.join(main, "config/regular/local.json"), "local config\n");
  mkdirSync(path.join(worktree, "config/target"), { recursive: true });
  symlinkSync("target", path.join(worktree, "config/aliased"));

  const result = await syncWorktreeFiles({
    cwd: worktree,
    exec: realGitExec,
    extraPaths: ["config/**/*.json"],
  });
  assert.deepEqual(result?.copied, ["config/regular/local.json"]);
  assert.equal(existsSync(path.join(worktree, "config/target/nested")), false);
});

test("preserves symlinks inside .pi without following external directories", posix, async (t) => {
  const { base, main, worktree } = createRepoWithWorktree(t);
  const externalSkill = path.join(base, "external-skill");
  write(path.join(externalSkill, "SKILL.md"), "# ext\n");
  mkdirSync(path.join(main, ".pi/skills"), { recursive: true });
  symlinkSync(externalSkill, path.join(main, ".pi/skills/ext"));

  const result = await syncWorktreeFiles({ cwd: worktree, exec: realGitExec });
  assert.ok(result);
  assert.deepEqual(result.copied, [".pi/skills/ext"]);
  const copiedLink = path.join(worktree, ".pi/skills/ext");
  assert.equal(lstatSync(copiedLink).isSymbolicLink(), true);
  assert.equal(readlinkSync(copiedLink), externalSkill);
});

test("works from a subdirectory of a linked worktree and is a no-op in main or non-git folders", async (t) => {
  const { base, main, worktree } = createRepoWithWorktree(t);
  write(path.join(main, ".env.local"), "SUB=1\n");

  assert.equal(hasLinkedGitFile(main), false);
  assert.equal(hasLinkedGitFile(worktree), true);
  assert.equal(hasLinkedGitFile(path.join(worktree, "apps/web")), true);
  assert.equal(hasLinkedGitFile(base), false);

  assert.equal(await syncWorktreeFiles({ cwd: main, exec: realGitExec }), undefined);
  assert.equal(await syncWorktreeFiles({ cwd: base, exec: realGitExec }), undefined);

  const result = await syncWorktreeFiles({
    cwd: path.join(worktree, "apps/web"),
    exec: realGitExec,
  });
  assert.ok(result);
  assert.deepEqual(result.copied, [".env.local"]);
});

test("skips bare repositories", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "pi-rex-bare-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bare = path.join(base, "repo.git");
  const worktree = path.join(base, "wt");
  gitSync(base, ["init", "--bare", "-q", bare]);
  // Create an initial commit via a temporary clone so a worktree can be added.
  const seed = path.join(base, "seed");
  gitSync(base, ["clone", "-q", bare, seed]);
  write(path.join(seed, "README.md"), "hi\n");
  gitSync(seed, ["add", "."]);
  gitSync(seed, ["commit", "-q", "-m", "init"]);
  gitSync(seed, ["push", "-q", "origin", "HEAD"]);
  gitSync(bare, ["worktree", "add", "-q", worktree]);

  assert.equal(await findLinkedWorktree(realGitExec, worktree), undefined);
});

test("extension session_start syncs inside Rex, notifies once, and respects rex.worktreeSync=false", async (t) => {
  const { main, worktree } = createRepoWithWorktree(t);
  write(path.join(main, ".pi/settings.json"), '{"ok":true}\n');
  write(path.join(main, ".env.local"), "TOKEN=xyz\n");

  const runStart = async (settings: unknown = {}) => {
    const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
    const notices: string[] = [];
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      exec: async (command: string, args: string[], options: { cwd: string; timeout: number }) => {
        if (command === "rex") return { stdout: "", stderr: "", code: 0, killed: false };
        const res = await realGitExec(command, args, options);
        return { ...res, stderr: "", killed: false };
      },
      getSettings: () => settings,
      registerTool: () => undefined,
      registerCommand: () => undefined,
    };
    const ctx = {
      cwd: worktree,
      mode: "print",
      sessionManager: { getSessionName: () => "Test" },
      ui: { notify: (message: string) => notices.push(message) },
    };
    rexExtension(pi as never);
    await Promise.all(
      (handlers.get("session_start") ?? []).map((handler) =>
        handler({ type: "session_start" }, ctx),
      ),
    );
    return notices;
  };

  // Outside Rex: does nothing.
  assert.deepEqual(await runStart(), []);
  assert.equal(existsSync(path.join(worktree, ".env.local")), false);

  // Inside Rex with worktreeSync disabled: does nothing.
  process.env.REX_SESSION = "s1";
  assert.deepEqual(await runStart({ rex: { worktreeSync: false } }), []);
  assert.equal(existsSync(path.join(worktree, ".env.local")), false);

  // Inside Rex with default settings: syncs and notifies.
  const firstNotices = await runStart();
  assert.equal(firstNotices.length, 1);
  assert.match(
    firstNotices[0] ?? "",
    /synced 2 worktree files \(.env\.local, \.pi\/settings\.json\)/,
  );
  assert.equal(readFileSync(path.join(worktree, ".env.local"), "utf8"), "TOKEN=xyz\n");
  assert.equal(readFileSync(path.join(worktree, ".pi/settings.json"), "utf8"), '{"ok":true}\n');

  // Second session_start: already synced, so silent.
  assert.deepEqual(await runStart(), []);
});
