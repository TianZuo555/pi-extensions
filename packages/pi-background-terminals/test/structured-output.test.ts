import assert from "node:assert/strict";
import test from "node:test";
import { BASH_STRUCTURED_OUTPUT_MAX_BYTES as cap } from "../src/constants.ts";
import type { OutputView, TerminalSnapshot } from "../src/domain.ts";
import { bashStructuredContent } from "../src/structured-output.ts";

function stream(text: string): OutputView {
  return { text, head: text, tail: "", totalBytes: Buffer.byteLength(text), truncatedBytes: 0 };
}
function terminal(stdout: OutputView, stderr: OutputView): TerminalSnapshot {
  return {
    id: "test",
    title: "test",
    command: "test",
    cwd: ".",
    status: "running",
    createdAt: 0,
    stdout,
    stderr,
  };
}
test("a full stdout budget does not leak a short stderr", () => {
  const snap = terminal(stream("x".repeat(cap)), stream("y".repeat(60000)));
  const result = bashStructuredContent({ ...snap, status: "done" });
  assert.equal(Buffer.byteLength(result.output), cap);
  assert.equal(result.truncated, true);
  assert.ok(!result.output.includes("y"));
});
test("live output respects UTF-8 and counts the separator and marker", () => {
  const snap = terminal(stream("🙂".repeat(180000)), stream("字".repeat(400000)));
  const result = bashStructuredContent(snap);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.output) <= cap);
  assert.ok(!result.output.includes("\ufffd"));
  assert.match(result.output, /bytes omitted/);
  assert.ok(result.output.endsWith("字"));
});
test("a missing archive still returns bounded retained output", () => {
  const view = {
    ...stream("a".repeat(1500000)),
    archiveComplete: true,
    spillPath: "missing-archive",
    truncatedBytes: 100,
    head: "a".repeat(750000),
    tail: "z".repeat(750000),
    totalBytes: 1500100,
  };
  const result = bashStructuredContent(terminal(view, stream("")));
  assert.ok(Buffer.byteLength(result.output) <= cap);
  assert.equal(result.truncated, true);
  assert.ok(result.output.endsWith("z"));
  assert.equal(result.full_output_path, undefined);
});
