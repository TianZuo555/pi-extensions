import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { OutputView, TerminalSnapshot } from "../src/domain.ts";
import {
  BASH_PARAMETER_DESCRIPTIONS,
  BASH_PROMPT_SNIPPET,
  BASH_TOOL_DESCRIPTION,
  buildBashProgress,
  buildBashResult,
  buildTerminalResultBatchMessage,
  buildTerminalResultMessage,
  deriveCommandTitle,
  MAX_COMPLETION_BATCH_CONTENT_BYTES,
  truncateUtf8WithMarker,
} from "../src/prompt.ts";

test("bash metadata states the managed-shell contract concisely", () => {
  assert.match(BASH_TOOL_DESCRIPTION, /background terminal/);
  assert.match(BASH_TOOL_DESCRIPTION, /a background terminal id/);
  assert.match(BASH_TOOL_DESCRIPTION, /fresh shell/);
  assert.match(BASH_TOOL_DESCRIPTION, /no interactive stdin/);
  assert.match(BASH_TOOL_DESCRIPTION, /working_dir/);
  // yield_time_ms waits, timeout kills: the pair models most often confuse.
  assert.match(BASH_TOOL_DESCRIPTION, /yield_time_ms sets the wait/);
  assert.match(BASH_TOOL_DESCRIPTION, /timeout kills the process tree/);
  assert.match(
    BASH_TOOL_DESCRIPTION,
    /Do not use sleep or repeated log reads to wait for completion/,
  );
  // Results are steered in at the next tool boundary, so continuing to work
  // (not sleeping or polling) is what delivers them.
  assert.match(BASH_TOOL_DESCRIPTION, /result arrives at a later tool call/);
  assert.match(BASH_TOOL_DESCRIPTION, /terminal_wait/);
  // Session data: a 1 s yield_time_ms moved quick tests and builds to the
  // background, and the model then called terminal_wait at once.
  assert.doesNotMatch(BASH_TOOL_DESCRIPTION, /short yield_time_ms/);
  assert.match(BASH_TOOL_DESCRIPTION, /Keep the default yield_time_ms/);
  assert.match(BASH_PARAMETER_DESCRIPTIONS.yieldTimeMs, /servers and watchers/);
  assert.match(
    BASH_PARAMETER_DESCRIPTIONS.yieldTimeMs,
    /Code Mode defaults to a 60s wait, then rejects with terminal_id/,
  );
  assert.match(BASH_PARAMETER_DESCRIPTIONS.yieldTimeMs, /running/);
  // The classic footgun: `cmd &` dies with the shell, so servers need their
  // own call (which auto-yields).
  assert.match(BASH_TOOL_DESCRIPTION, /`cmd &` dies with its shell/);
  assert.match(BASH_PARAMETER_DESCRIPTIONS.command, /script/);
  assert.match(BASH_PARAMETER_DESCRIPTIONS.yieldTimeMs, /default 10000, clamped to 250-300000/);
  assert.match(BASH_PARAMETER_DESCRIPTIONS.timeout, /no default/i);
  assert.match(BASH_PARAMETER_DESCRIPTIONS.workingDir, /session cwd/);
  // The schema carries exclusiveMinimum/maximum for timeout, so prose must not
  // spend tokens repeating them.
  assert.doesNotMatch(BASH_PARAMETER_DESCRIPTIONS.timeout, /maximum/i);
  assert.ok(BASH_TOOL_DESCRIPTION.length <= 850);
  assert.ok(BASH_PROMPT_SNIPPET.length <= 50);
});

test("default titles expose work after repeated setup prefixes", () => {
  const root = "/Users/example/a/very/long/pi-coding-agent/install/path";
  assert.equal(
    deriveCommandTitle(`D=${root}; grep -rn 'contextTokens' $D/docs/*.md | head -20`),
    "grep -rn 'contextTokens' $D/docs/*.md | head -20",
  );
  assert.equal(deriveCommandTitle(`cd ${root} && npm test`), "npm test");
  assert.equal(deriveCommandTitle("ignored", "Meaningful title"), "Meaningful title");

  const long = deriveCommandTitle(`printf '${"x".repeat(120)}'`);
  assert.equal(long.length, 80);
  assert.match(long, / … /);
});

function view(overrides: Partial<OutputView> = {}): OutputView {
  return {
    text: "",
    head: "",
    tail: "",
    totalBytes: 0,
    truncatedBytes: 0,
    archiveComplete: false,
    ...overrides,
  };
}

function snap(overrides: Partial<TerminalSnapshot> = {}): TerminalSnapshot {
  return {
    id: "bt-1",
    command: "sleep 999",
    title: "test",
    cwd: "/tmp",
    pid: 123,
    status: "done",
    createdAt: Date.now() - 5_000,
    settledAt: Date.now(),
    exitCode: 0,
    stdout: view(),
    stderr: view(),
    ...overrides,
  };
}

test("yielded result points at terminal_wait and terminal_stop instead of polling", () => {
  const text = buildBashResult(
    snap({
      status: "running",
      settledAt: undefined,
      exitCode: undefined,
      stdout: view({ text: "ready\n", head: "ready\n", totalBytes: 6 }),
    }),
  );
  assert.match(text, /still running as background terminal bt-1/);
  assert.match(text, /never sleep or poll/);
  assert.match(text, /arrives automatically after a later tool call — keep working/);
  assert.match(text, /call terminal_wait/);
  assert.match(text, /terminal_stop/);
  // pid and title arrive once, via the metadata line, not twice.
  assert.equal(text.match(/pid 123/g)?.length, 1);
  assert.match(text, /stdout:\nready/);
});

test("a yielded result gives the log path of a server that the model must check later", () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bt-yield-"));
  const stdoutPath = path.join(spillDir, "bt-1.stdout.log");
  const stderrPath = path.join(spillDir, "bt-1.stderr.log");
  try {
    fs.writeFileSync(stdoutPath, "ready\n");
    fs.writeFileSync(stderrPath, "");
    const text = buildBashResult(
      snap({
        status: "running",
        settledAt: undefined,
        exitCode: undefined,
        stdout: view({ text: "ready\n", head: "ready\n", totalBytes: 6, spillPath: stdoutPath }),
        stderr: view({ spillPath: stderrPath }),
      }),
    );
    assert.ok(text.includes(`Logs: ${stdoutPath}, ${stderrPath}`));
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test("every settled result names the directory the command actually ran in", () => {
  // The common wrong-directory mistake is assuming a cwd that was never set, so
  // the session cwd is exactly the case that must not be silent.
  assert.match(
    buildBashResult(snap({ cwd: "/repo/packages/x" })),
    /Command finished in .* \(exit 0\) in \/repo\/packages\/x\./,
  );
  assert.match(buildBashResult(snap({ cwd: "/repo" })), /\(exit 0\) in \/repo\./);
  assert.match(
    buildBashResult(snap({ cwd: "/repo", status: "timed_out" })),
    /timed out after .* in \/repo\./,
  );
});

test("quick completion returns ordinary bash output without terminal identity", () => {
  const text = buildBashResult(
    snap({
      stdout: view({ text: "done\n", head: "done\n", totalBytes: 5 }),
    }),
  );
  assert.match(text, /Command finished in 5s \(exit 0\)/);
  assert.match(text, /stdout:\ndone/);
  assert.doesNotMatch(text, /bt-1|background terminal/);
  assert.ok(!text.includes("stderr:\n"), "empty stderr section omitted");
});

test("initial progress does not claim the command already yielded", () => {
  const text = buildBashProgress(
    snap({ status: "running", settledAt: undefined, exitCode: undefined }),
  );
  assert.match(text, /during the initial wait/);
  assert.match(text, /only if it outlives that wait/);
  assert.doesNotMatch(text, /background terminal bt-1/);
});

test("truncated output gives the path of the full log", () => {
  const head = `startup\n${"h".repeat(20 * 1024)}`;
  const tail = `${"t".repeat(20 * 1024)}\nlatest failure`;
  const totalBytes = 5 * 1024 * 1024;
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bt-prompt-"));
  const spillPath = path.join(spillDir, "stdout.log");
  fs.writeFileSync(spillPath, "complete capture");

  try {
    const text = buildBashResult(
      snap({
        status: "failed",
        exitCode: 1,
        stdout: view({
          text: `${head}\n... middle omitted ...\n${tail}`,
          head,
          tail,
          totalBytes,
          truncatedBytes: totalBytes - Buffer.byteLength(head) - Buffer.byteLength(tail),
          spillPath,
          archiveComplete: true,
        }),
      }),
    );

    assert.match(text, /startup/);
    assert.match(text, /latest failure/);
    assert.match(text, /omitted/);
    assert.match(text, /bounded head\+tail/);
    assert.ok(text.includes(`full log: ${spillPath}`));
    assert.doesNotMatch(text, /terminal_log_read|archive ref/);

    // A deferred snapshot can keep the path of a log that the retention limit
    // deleted. A missing file must not become a dangling path.
    fs.rmSync(spillPath);
    const expired = buildBashResult(
      snap({
        status: "failed",
        exitCode: 1,
        stdout: view({
          text: `${head}\n... middle omitted ...\n${tail}`,
          head,
          tail,
          totalBytes,
          truncatedBytes: totalBytes - Buffer.byteLength(head) - Buffer.byteLength(tail),
          spillPath,
        }),
      }),
    );
    assert.equal(expired.includes(spillPath), false);
    assert.match(expired, /full log unavailable/);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test("a log that is still written is marked as partial", () => {
  const text = buildTerminalResultMessage(
    snap({
      stdout: view({
        text: "head\n... middle omitted ...\ntail",
        head: "head",
        tail: "tail",
        totalBytes: 100,
        truncatedBytes: 90,
        spillPath: process.execPath,
        archiveComplete: false,
      }),
    }),
  );
  assert.ok(text.includes(`full log (still written): ${process.execPath}`));
});

test("line-bounded output does not duplicate overlapping head and tail", () => {
  const output = Array.from({ length: 41 }, (_, index) => `line-${index + 1}`).join("\n");
  const text = buildTerminalResultMessage(
    snap({
      stdout: view({
        text: output,
        head: output,
        totalBytes: Buffer.byteLength(output),
      }),
    }),
  );
  const lines = text.split("\n");
  for (let index = 1; index <= 41; index++) {
    assert.ok(
      lines.filter((line) => line === `line-${index}`).length <= 1,
      `line ${index} was duplicated`,
    );
  }
  assert.match(text, /omitted/);
});

test("byte-bounded output de-duplicates line-rounded windows", () => {
  const output = Array.from(
    { length: 5 },
    (_, index) => `line-${index + 1}:${"x".repeat(1_700)}`,
  ).join("\n");
  const text = buildTerminalResultMessage(
    snap({
      stdout: view({
        text: output,
        head: output,
        totalBytes: Buffer.byteLength(output),
      }),
    }),
  );
  const lines = text.split("\n");
  for (let index = 1; index <= 5; index++) {
    assert.ok(
      lines.filter((line) => line.startsWith(`line-${index}:`)).length <= 1,
      `line ${index} was duplicated`,
    );
  }
});

test("completion message reports kill vs exit", () => {
  const killed = buildTerminalResultMessage(
    snap({ status: "killed", exitCode: undefined, signal: "SIGTERM" }),
  );
  assert.match(killed, /was killed after/);

  const failed = buildTerminalResultMessage(
    snap({
      status: "failed",
      exitCode: 3,
      stderr: view({ text: "boom\n", head: "boom\n", totalBytes: 5 }),
    }),
  );
  assert.match(failed, /exited \(exit 3\)/);
  assert.match(failed, /stderr:\nboom/);

  const timedOut = buildTerminalResultMessage(
    snap({
      status: "timed_out",
      timeoutMs: 1_000,
      exitCode: undefined,
      signal: "SIGTERM",
    }),
  );
  assert.match(timedOut, /timed out after/);
});

test("an isolated completion keeps the existing message shape", () => {
  const terminal = snap();
  assert.equal(buildTerminalResultBatchMessage([terminal]), buildTerminalResultMessage(terminal));
});

test("the truncation marker stays inside an arbitrarily small UTF-8 budget", () => {
  const maximumBytes = 17;
  const truncated = truncateUtf8WithMarker("界".repeat(100), maximumBytes);

  assert.ok(Buffer.byteLength(truncated) <= maximumBytes);
  assert.doesNotMatch(truncated, /�/);
});

test("batched completions retain every terminal summary within one bounded message", () => {
  const output = "界".repeat(10_000);
  const terminals = Array.from({ length: 8 }, (_, index) =>
    snap({
      id: `bt-${index + 1}`,
      title: `batch command ${index + 1}`,
      stdout: view({
        text: output,
        head: output,
        totalBytes: Buffer.byteLength(output),
      }),
    }),
  );

  const message = buildTerminalResultBatchMessage(terminals);
  assert.ok(Buffer.byteLength(message) <= MAX_COMPLETION_BATCH_CONTENT_BYTES);
  assert.match(message, /^8 background terminals completed\./);
  for (const terminal of terminals) {
    assert.match(message, new RegExp(`Background terminal ${terminal.id} `));
  }
  // Per-terminal budgeting means every terminal keeps its bounded view line —
  // end-truncating an assembled batch used to cut exactly these off the last
  // terminals.
  assert.equal((message.match(/stdout bounded head\+tail/g) ?? []).length, terminals.length);
  // The model cannot run /ps.
  assert.doesNotMatch(message, /use \/ps/);
});

test("a tight batch budget keeps every log path and stderr pointer", () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bt-batch-"));
  const spillPath = path.join(spillDir, "stdout.log");
  try {
    fs.writeFileSync(spillPath, "capture");
    const output = "x".repeat(40_000);
    const terminals = Array.from({ length: 8 }, (_, index) =>
      snap({
        id: `bt-${index + 1}`,
        title: `batch ${index + 1}`,
        status: "failed",
        exitCode: 1,
        stdout: view({
          text: output,
          head: output.slice(0, 4_096),
          tail: output.slice(-4_096),
          totalBytes: Buffer.byteLength(output),
          truncatedBytes: Buffer.byteLength(output) - 8_192,
          spillPath,
          archiveComplete: true,
        }),
        stderr: view({ text: "boom\n", head: "boom\n", totalBytes: 5 }),
      }),
    );

    const message = buildTerminalResultBatchMessage(terminals);
    assert.ok(Buffer.byteLength(message) <= MAX_COMPLETION_BATCH_CONTENT_BYTES);
    for (const terminal of terminals) {
      assert.ok(
        message.includes(`Background terminal ${terminal.id} `),
        `${terminal.id} lost its summary`,
      );
    }
    assert.equal(
      message.split(`full log: ${spillPath}`).length - 1,
      terminals.length,
      "each terminal keeps its log path",
    );
    assert.match(message, /stderr/);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test("failed and timed-out completions keep the diagnostic output budget", () => {
  const output = Array.from({ length: 1_000 }, (_, index) => `line-${index + 1}`).join("\n");
  const failed = buildTerminalResultMessage(
    snap({
      status: "failed",
      exitCode: 1,
      stdout: view({
        text: output,
        head: output,
        totalBytes: Buffer.byteLength(output),
      }),
    }),
  );
  const timedOut = buildTerminalResultMessage(
    snap({
      status: "timed_out",
      stdout: view({
        text: output,
        head: output,
        totalBytes: Buffer.byteLength(output),
      }),
    }),
  );
  const successful = buildTerminalResultMessage(
    snap({
      stdout: view({
        text: output,
        head: output,
        totalBytes: Buffer.byteLength(output),
      }),
    }),
  );

  assert.ok(failed.length > successful.length);
  assert.ok(timedOut.length > successful.length);
  assert.match(failed, /line-1/);
  assert.match(failed, /line-1000/);
  assert.match(timedOut, /line-1000/);
});

test("completion output is shorter than the initial bash result", () => {
  const output = Array.from({ length: 1_000 }, (_, index) => `line-${index + 1}`).join("\n");
  const terminal = snap({
    stdout: view({
      text: output,
      head: output,
      totalBytes: Buffer.byteLength(output),
    }),
  });

  const completion = buildTerminalResultMessage(terminal);
  const initial = buildBashResult(terminal);

  assert.ok(completion.length < initial.length);
  assert.match(completion, /line-1/);
  assert.match(completion, /line-1000/);
  assert.match(completion, /bounded head\+tail/);
});
