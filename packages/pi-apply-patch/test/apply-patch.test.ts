import assert from "node:assert/strict";
import { link, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyPatch, parseApplyPatch } from "../lib/apply-patch.ts";

function patch(body: string): string {
  return `*** Begin Patch\n${body}\n*** End Patch`;
}

async function withTempDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-apply-patch-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function isCaseInsensitiveDirectory(directory: string): Promise<boolean> {
  const path = join(directory, "case-sensitivity-probe");
  await writeFile(path, "probe", "utf8");
  try {
    const [originalMetadata, variantMetadata] = await Promise.all([
      stat(path),
      stat(join(directory, "CASE-SENSITIVITY-PROBE")),
    ]);
    return (
      originalMetadata.dev === variantMetadata.dev && originalMetadata.ino === variantMetadata.ino
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  } finally {
    await rm(path, { force: true });
  }
}

test("parses Codex add, delete, update, move, and environment headers", () => {
  const document = parseApplyPatch(
    patch(`*** Environment ID: local
*** Add File: new.txt
+hello
*** Delete File: old.txt
*** Update File: source.txt
*** Move to: renamed.txt
@@ section
-old
+new`),
  );

  assert.equal(document.environmentId, "local");
  assert.deepEqual(document.hunks, [
    { kind: "add", path: "new.txt", contents: "hello\n" },
    { kind: "delete", path: "old.txt" },
    {
      kind: "update",
      path: "source.txt",
      movePath: "renamed.txt",
      chunks: [
        {
          changeContext: "section",
          oldLines: ["old"],
          newLines: ["new"],
          contextLineIndices: [],
          isEndOfFile: false,
        },
      ],
    },
  ]);
});

test("accepts Codex heredoc wrappers and a patch without a final newline", () => {
  const document = parseApplyPatch(
    `<<'EOF'\n*** Begin Patch\n*** Add File: file.txt\n+content\n*** End Patch\nEOF`,
  );
  assert.equal(document.hunks[0]?.kind, "add");
});

test("updates with exact, whitespace-tolerant, Unicode, and context matching", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "main.ts");
    await writeFile(path, `function greet() {\n  return "hi";\n}\n\nconst value — 1;\n`, "utf8");

    const result = await applyPatch(
      patch(`*** Update File: main.ts
@@ function greet() {
-return "hi";
+return "hello";
@@
-const value - 1;
+const value = 2;`),
      directory,
    );

    assert.equal(
      await readFile(path, "utf8"),
      `function greet() {\nreturn "hello";\n}\n\nconst value = 2;\n`,
    );
    assert.equal(result.details.changes.length, 1);
    assert.match(result.summary, /M main\.ts/);
  });
});

test("inserts context-only additions after the matched context", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "insert.txt");
    await writeFile(path, "function foo\nold line\nend\n", "utf8");

    await applyPatch(
      patch(`*** Update File: insert.txt
@@ function foo
+inserted line
@@ old line
+inserted after old line`),
      directory,
    );

    assert.equal(
      await readFile(path, "utf8"),
      "function foo\ninserted line\nold line\ninserted after old line\nend\n",
    );
  });
});

test("matches later chunks against content introduced by earlier chunks", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "sequential.txt");
    await writeFile(path, "a\n", "utf8");

    await applyPatch(
      patch(`*** Update File: sequential.txt
@@
-a
+b
@@ b
+added after b`),
      directory,
    );

    assert.equal(await readFile(path, "utf8"), "b\nadded after b\n");
  });
});

test("preserves the separator before an insertion after an unterminated final line", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "insert-unterminated.txt");
    await writeFile(path, "one", "utf8");

    await applyPatch(
      patch(`*** Update File: insert-unterminated.txt
@@ one
+two`),
      directory,
    );

    assert.equal(await readFile(path, "utf8"), "one\ntwo\n");
  });
});

test("rejects an EOF marker when a context-only insertion is not at EOF", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "insert-eof.txt");
    await writeFile(path, "needle\nfollowing\n", "utf8");

    await assert.rejects(
      () =>
        applyPatch(
          patch(`*** Update File: insert-eof.txt
@@ needle
+inserted
*** End of File`),
          directory,
        ),
      /Failed to find context 'needle'/i,
    );
    assert.equal(await readFile(path, "utf8"), "needle\nfollowing\n");
  });
});

test("preserves an unterminated final line when updating an earlier line", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "unterminated.txt");
    await writeFile(path, "one\ntwo", "utf8");

    await applyPatch(
      patch(`*** Update File: unterminated.txt
@@
-one
+updated`),
      directory,
    );

    assert.equal(await readFile(path, "utf8"), "updated\ntwo");
  });
});

test("preserves an unterminated final line when replacing it", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "replaced-unterminated.txt");
    await writeFile(path, "one\ntwo", "utf8");

    await applyPatch(
      patch(`*** Update File: replaced-unterminated.txt
@@
-two
+three`),
      directory,
    );

    assert.equal(await readFile(path, "utf8"), "one\nthree");
  });
});

test("preserves existing line endings and adds at end of file", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "crlf.txt");
    await writeFile(path, "one\r\ntwo", "utf8");

    await applyPatch(
      patch(`*** Update File: crlf.txt
@@
-two
+three
*** End of File`),
      directory,
    );

    assert.equal(await readFile(path, "utf8"), "one\r\nthree\r\n");
  });
});

test("applies multiple file operations and creates parent directories", async () => {
  await withTempDirectory(async (directory) => {
    await writeFile(join(directory, "delete.txt"), "remove me\n", "utf8");
    await writeFile(join(directory, "move.txt"), "old\n", "utf8");

    const result = await applyPatch(
      patch(`*** Add File: nested/add.txt
+created
*** Update File: move.txt
*** Move to: renamed/move.txt
@@
-old
+new
*** Delete File: delete.txt`),
      directory,
    );

    assert.equal(await readFile(join(directory, "nested/add.txt"), "utf8"), "created\n");
    assert.equal(await readFile(join(directory, "renamed/move.txt"), "utf8"), "new\n");
    await assert.rejects(() => stat(join(directory, "move.txt")), { code: "ENOENT" });
    await assert.rejects(() => stat(join(directory, "delete.txt")), { code: "ENOENT" });
    assert.deepEqual(
      result.details.changes.map((change) => change.operation),
      ["add", "move", "delete"],
    );
  });
});

test("moves files safely when only the case changes", async () => {
  await withTempDirectory(async (directory) => {
    await writeFile(join(directory, "foo.txt"), "old\n", "utf8");

    await applyPatch(
      patch(`*** Update File: foo.txt
*** Move to: FOO.txt
@@
-old
+new`),
      directory,
    );

    assert.equal(await readFile(join(directory, "FOO.txt"), "utf8"), "new\n");
    assert.deepEqual(await readdir(directory), ["FOO.txt"]);
  });
});

test("matches virtual paths with different case on case-insensitive filesystems", async () => {
  await withTempDirectory(async (directory) => {
    if (!(await isCaseInsensitiveDirectory(directory))) return;

    await applyPatch(
      patch(`*** Add File: virtual.txt
+old
*** Update File: VIRTUAL.TXT
@@
-old
+new`),
      directory,
    );

    assert.equal(await readFile(join(directory, "VIRTUAL.TXT"), "utf8"), "new\n");
    assert.deepEqual(await readdir(directory), ["virtual.txt"]);
  });
});

test("validates every hunk before writing any file", async () => {
  await withTempDirectory(async (directory) => {
    const first = join(directory, "first.txt");
    await writeFile(first, "one\n", "utf8");

    await assert.rejects(
      () =>
        applyPatch(
          patch(`*** Update File: first.txt
@@
-one
+changed
*** Update File: missing.txt
@@
-old
+new`),
          directory,
        ),
      /cannot update missing\.txt/i,
    );
    assert.equal(await readFile(first, "utf8"), "one\n");
  });
});

test("preflights parent path conflicts", async () => {
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () =>
        applyPatch(
          patch(`*** Add File: parent
+file
*** Add File: parent/child.txt
+child`),
          directory,
        ),
      /parent .* is a file/i,
    );
    await assert.rejects(() => stat(join(directory, "parent")), { code: "ENOENT" });
  });
});

test("preflights virtual parent path conflicts", async () => {
  await withTempDirectory(async (directory) => {
    await assert.rejects(
      () =>
        applyPatch(
          patch(`*** Add File: parent/child.txt
+child
*** Add File: parent
+file`),
          directory,
        ),
      /cannot add parent: path is a directory/i,
    );
    await assert.rejects(() => stat(join(directory, "parent")), { code: "ENOENT" });
  });
});

test("rejects malformed patches", () => {
  assert.throws(() => parseApplyPatch("bad"), /first line/i);
  assert.throws(
    () =>
      parseApplyPatch(
        patch(`*** Update File: file.txt
*** End Patch`),
      ),
    /Update file hunk/i,
  );
});

test("uses the first matching sequence like Codex apply_patch", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "ambiguous.txt");
    await writeFile(path, "same\nsame\n", "utf8");
    await applyPatch(
      patch(`*** Update File: ambiguous.txt
@@
-same
+changed`),
      directory,
    );
    assert.equal(await readFile(path, "utf8"), "changed\nsame\n");
  });
});

test("matches @@ context together with *** End of File on normal updates", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "eof-context.ts");
    await writeFile(path, "function foo() {\n  return 1;\n}\n", "utf8");

    await applyPatch(
      patch(`*** Update File: eof-context.ts
@@ function foo() {
-  return 1;
+  return 2;
 }
*** End of File`),
      directory,
    );

    assert.equal(await readFile(path, "utf8"), "function foo() {\n  return 2;\n}\n");
  });
});

test("removes the source entry when moving onto a hard link of the same file", async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, "source.txt");
    const destination = join(directory, "hardlink.txt");
    await writeFile(source, "old\n", "utf8");
    await link(source, destination);

    await applyPatch(
      patch(`*** Update File: source.txt
*** Move to: hardlink.txt
@@
-old
+new`),
      directory,
    );

    assert.equal(await readFile(destination, "utf8"), "new\n");
    await assert.rejects(() => stat(source), { code: "ENOENT" });
  });
});

test("accepts Markdown code fences and trims extra spaces in file headers", () => {
  const document = parseApplyPatch(
    "```patch\n*** Begin Patch\n*** Add File:   trimmed.txt\n+hello\n*** End Patch\n```",
  );
  assert.deepEqual(document.hunks, [{ kind: "add", path: "trimmed.txt", contents: "hello\n" }]);
});

test("rejects additional chunks after *** End of File", () => {
  assert.throws(
    () =>
      parseApplyPatch(
        patch(`*** Update File: file.txt
@@
-a
+b
*** End of File
@@
-c
+d`),
      ),
    /after '\*\*\* End of File'/i,
  );
});

test("preserves the file when moving through a directory symlink to the same entry", async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, "source.txt");
    const alias = join(directory, "alias");
    await writeFile(source, "old\n", "utf8");
    await symlink(directory, alias, process.platform === "win32" ? "junction" : "dir");

    await applyPatch(
      patch(`*** Update File: source.txt
*** Move to: alias/source.txt
@@
-old
+new`),
      directory,
    );

    assert.equal(await readFile(join(alias, "source.txt"), "utf8"), "new\n");
    assert.equal(await readFile(source, "utf8"), "new\n");
  });
});

test("moves a source symlink onto its target without replacing the target with itself", async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, "symlink.txt");
    const destination = join(directory, "target.txt");
    await writeFile(destination, "old\n", "utf8");
    await symlink(destination, source);

    await applyPatch(
      patch(`*** Update File: symlink.txt
*** Move to: target.txt
@@
-old
+new`),
      directory,
    );

    assert.equal(await readFile(destination, "utf8"), "new\n");
    assert.deepEqual(await readdir(directory), ["target.txt"]);
  });
});

test("preserves the file when moving onto a symlink pointing to the source", async () => {
  await withTempDirectory(async (directory) => {
    const source = join(directory, "source.txt");
    const destination = join(directory, "symlink.txt");
    await writeFile(source, "old\n", "utf8");
    await symlink(source, destination);

    await applyPatch(
      patch(`*** Update File: source.txt
*** Move to: symlink.txt
@@
-old
+new`),
      directory,
    );

    assert.equal(await readFile(destination, "utf8"), "new\n");
    await assert.rejects(() => stat(source), { code: "ENOENT" });
  });
});
