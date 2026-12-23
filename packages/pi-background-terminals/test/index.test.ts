import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import backgroundTerminals, { createBackgroundTerminalsExtension } from "../index.ts";

function command(script: string) {
  const encoded = Buffer.from(script).toString("base64");
  return `node -e "eval(Buffer.from('${encoded}','base64').toString())"`;
}

const testExtension = createBackgroundTerminalsExtension({
  resolveShellSettings: () => ({}),
});

function harness(extension = testExtension) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messageRenderers = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];

  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      const current = handlers.get(name) ?? [];
      current.push(handler);
      handlers.set(name, current);
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand(name: string, definition: any) {
      commands.set(name, definition);
    },
    registerMessageRenderer(name: string, renderer: any) {
      messageRenderers.set(name, renderer);
    },
    getThinkingLevel() {
      return "high";
    },
    sendMessage(message: any, options: any) {
      messages.push({ message, options });
    },
  } as unknown as ExtensionAPI;

  extension(pi);
  const ctx = {
    cwd: process.cwd(),
    hasUI: false,
    mode: "print",
    isIdle: () => true,
    isProjectTrusted: () => false,
    model: { provider: "test-provider", id: "test-model" },
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionFile: () => "/tmp/test-session.jsonl",
    },
  } as any;
  for (const handler of handlers.get("session_start") ?? []) {
    handler({}, ctx);
  }

  return {
    pi,
    handlers,
    tools,
    commands,
    messageRenderers,
    messages,
    ctx,
    async shutdown() {
      for (const handler of handlers.get("session_shutdown") ?? []) {
        await handler({}, ctx);
      }
    },
  };
}

async function pollUntil(
  check: () => boolean,
  timeoutMs = process.platform === "win32" ? 15_000 : 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

test("a pre-aborted Bash call does not initialize or spawn", async () => {
  let initialized = false;
  const app = harness(
    createBackgroundTerminalsExtension({
      resolveShellSettings: () => ({}),
      createRuntime: () => {
        initialized = true;
        throw new Error("must not initialize");
      },
      createForegroundBash: () => {
        throw new Error("must not fall back");
      },
    }),
  );
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(
      app.tools
        .get("bash")
        .execute("aborted", { command: "echo forbidden" }, controller.signal, undefined, app.ctx),
      { name: "AbortError" },
    );
    assert.equal(initialized, false);
  } finally {
    await app.shutdown();
  }
});

test("cancellation during manager initialization prevents spawn and fallback", async () => {
  const { createTerminalRuntime } = await import("../src/runtime.ts");
  const { TerminalManager } = await import("../src/manager.ts");
  const runtime = createTerminalRuntime();
  const controller = new AbortController();
  const manager = await runtime.runPromise(TerminalManager);
  const abortingRuntime = new Proxy(runtime, {
    get(target, property, receiver) {
      if (property !== "runPromise") return Reflect.get(target, property, receiver);
      return (effect: Parameters<typeof runtime.runPromise>[0]) => {
        const result = runtime.runPromise(effect);
        controller.abort();
        return result;
      };
    },
  });
  const app = harness(
    createBackgroundTerminalsExtension({
      resolveShellSettings: () => ({}),
      createRuntime: () => abortingRuntime,
      createForegroundBash: () => {
        throw new Error("must not fall back");
      },
    }),
  );
  try {
    await assert.rejects(
      app.tools
        .get("bash")
        .execute(
          "aborted-init",
          { command: "echo forbidden" },
          controller.signal,
          undefined,
          app.ctx,
        ),
      { name: "AbortError" },
    );
    assert.equal(manager.view.size(), 0);
  } finally {
    await app.shutdown();
  }
});

test("extension overrides bash, adds wait and stop, and keeps the user /ps command", async () => {
  const app = harness(backgroundTerminals);
  try {
    assert.deepEqual([...app.tools.keys()], ["bash", "terminal_wait", "terminal_stop"]);
    assert.deepEqual([...app.commands.keys()], ["ps"]);
  } finally {
    await app.shutdown();
  }
});

test("background tool metadata stays concise", async () => {
  const app = harness(backgroundTerminals);
  try {
    const budgets = new Map([
      ["bash", 1_450],
      ["terminal_wait", 700],
      ["terminal_stop", 400],
    ]);

    for (const [name, tool] of app.tools) {
      for (const [parameter, schema] of Object.entries(tool.parameters.properties)) {
        assert.ok(
          (schema as { description?: string }).description,
          `${name}.${parameter} has no description`,
        );
      }
      const modelChars =
        JSON.stringify({
          name,
          description: tool.description,
          parameters: tool.parameters,
        }).length +
        (tool.promptSnippet?.length ?? 0) +
        (tool.promptGuidelines ?? []).reduce(
          (total: number, guideline: string) => total + guideline.length,
          0,
        );
      assert.ok(
        modelChars <= budgets.get(name)!,
        `${name} prompt budget exceeded: ${modelChars} chars`,
      );
    }
  } finally {
    await app.shutdown();
  }
});

test("a truncated bash result gives the path of the full log", async () => {
  const app = harness();
  try {
    // The script makes the output: a 200 KB command line fails with E2BIG on
    // Linux and is too long for the Windows command line.
    const result = await app.tools.get("bash").execute(
      "call-log-source",
      {
        command: command('process.stdout.write("0123456789".repeat(20_000))'),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const file = /full log: (\S+)\]/.exec(result.content[0].text)?.[1];
    assert.ok(file, result.content[0].text);
    assert.equal(fs.readFileSync(file, "utf8"), "0123456789".repeat(20_000));
  } finally {
    await app.shutdown();
  }
});

test("renderers distinguish quick bash from actually yielded terminals", async () => {
  const app = harness();
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;
  try {
    const tool = app.tools.get("bash");
    const call = tool.renderCall({ command: "printf visible-command" }, theme, {});
    assert.equal(call.render(120).join("\n").trimEnd(), "$ printf visible-command");

    // Ctrl+O expansion shows the full command text instead of the title
    // (render pads each line to width — compare trimmed lines).
    const expandedCall = tool.renderCall({ command: "printf first\nprintf second" }, theme, {
      expanded: true,
    });
    assert.deepEqual(
      expandedCall.render(120).map((line: string) => line.trimEnd()),
      ["$ printf first", "printf second"],
    );
    const collapsedCall = tool.renderCall({ command: "printf first\nprintf second" }, theme, {
      expanded: false,
    });
    assert.equal(collapsedCall.render(120).join("\n").trimEnd(), "$ printf first printf second");

    const quick = tool.renderResult(
      {
        content: [
          {
            type: "text",
            text: ["Command finished in 0s (exit 0).", "", "stdout:", "visible-output"].join("\n"),
          },
        ],
        // Structured details — not the text — decide the row shape.
        details: { id: "bt-1111111111111111-1", status: "done", yielded: false },
      },
      { isPartial: false, expanded: false },
      theme,
      { isError: false },
    );
    const renderedQuick = quick.render(120).join("\n").trimEnd();
    assert.match(renderedQuick, /bash done.*\/ps for details/);
    assert.match(renderedQuick, /stdout:\s*\nvisible-output/);
    assert.doesNotMatch(renderedQuick, /terminal bt-/);

    const yielded = tool.renderResult(
      {
        content: [
          {
            type: "text",
            text: [
              'Command is still running as background terminal bt-0123456789abcdef-9 "server".',
              'bt-0123456789abcdef-9 [running] "server" (pid 99)',
              "",
              "stdout:",
              "startup-output",
            ].join("\n"),
          },
        ],
        details: {
          id: "bt-0123456789abcdef-9",
          status: "running",
          yielded: true,
        },
      },
      { isPartial: false, expanded: true },
      theme,
      { isError: false },
    );
    const renderedYielded = yielded.render(120).join("\n").trimEnd();
    assert.match(renderedYielded, /terminal bt-0123456789abcdef-9 running.*\/ps to inspect/);
    assert.doesNotMatch(renderedYielded, /stdout|startup-output|server"/);

    // Text that merely *looks* like a status word cannot mislabel the row:
    // a cwd named "killed" is content, not state.
    const cwdCoincidence = tool.renderResult(
      {
        content: [
          {
            type: "text",
            text: "Command finished in 0s (exit 0) in /repo/killed-jobs.\n\nstdout:\nok",
          },
        ],
        details: { id: "bt-2222222222222222-2", status: "done", yielded: false },
      },
      { isPartial: false, expanded: false },
      theme,
      { isError: false },
    );
    assert.match(cwdCoincidence.render(120).join("\n").trimEnd(), /bash done.*\/ps for details/);
    // An Esc-aborted initial wait carries the *live* status, not a failure.
    const abortedWait = tool.renderResult(
      {
        content: [
          {
            type: "text",
            text: "Initial wait aborted; bt-3333333333333333-3 continues in the background and will report when it exits.",
          },
        ],
        details: { id: "bt-3333333333333333-3", status: "running", yielded: true },
      },
      { isPartial: false, expanded: false },
      theme,
      { isError: true },
    );
    assert.match(
      abortedWait.render(120).join("\n").trimEnd(),
      /terminal bt-3333333333333333-3 running/,
    );

    const completionRenderer = app.messageRenderers.get("background-terminal-result");
    const completion = completionRenderer(
      {
        content: "Background terminal bt-9 exited.\n\nstdout:\nlater-output",
        details: {
          id: "bt-9",
          title: "server",
          status: "done",
          exitCode: 0,
        },
      },
      { expanded: true },
      theme,
    );
    const renderedCompletion = completion.render(120).join("\n").trimEnd();
    assert.match(renderedCompletion, /terminal bt-9.*\/ps to inspect/);
    assert.doesNotMatch(renderedCompletion, /stdout|later-output|server/);

    const completionBatch = completionRenderer(
      {
        content: "3 background terminals completed.",
        details: {
          count: 3,
          ids: ["bt-1", "bt-2", "bt-3"],
          results: [
            { id: "bt-1", status: "done", exitCode: 0 },
            { id: "bt-2", status: "failed", exitCode: 1 },
            { id: "bt-3", status: "done", exitCode: 0 },
          ],
        },
      },
      { expanded: true },
      theme,
    );
    assert.match(
      completionBatch.render(120).join("\n").trimEnd(),
      /3 terminals.*1 failed.*\/ps to inspect/,
    );
  } finally {
    await app.shutdown();
  }
});

test("yield wait schema delegates bounds to manager clamping", async () => {
  const app = harness();
  try {
    const schema = app.tools.get("bash").parameters;
    assert.equal(Check(schema, { command: "true", yield_time_ms: 120_000 }), true);
    assert.equal(Check(schema, { command: "true", yield_time_ms: -1 }), true);
    assert.equal(Check(schema, { command: "true", yield_time_ms: 1.5 }), false);
  } finally {
    await app.shutdown();
  }
});

test("a command that only mutates the discarded shell is refused before spawning", async () => {
  const app = harness();
  try {
    await assert.rejects(
      app.tools
        .get("bash")
        .execute(
          "call-cd-only",
          { command: "cd /tmp", yield_time_ms: 30_000 },
          undefined,
          undefined,
          app.ctx,
        ),
      /was not executed.*working_dir/is,
    );
    // The same directory change with real work attached still runs.
    const result = await app.tools
      .get("bash")
      .execute(
        "call-cd-with-work",
        { command: "cd /tmp && pwd", yield_time_ms: 30_000 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.match(result.content[0].text, /tmp/);
  } finally {
    await app.shutdown();
  }
});

test("re-running a still-running command is refused instead of duplicating it", async () => {
  const app = harness();
  try {
    const tool = app.tools.get("bash");
    const script = command("setTimeout(() => {}, 2000)");
    const first = await tool.execute(
      "call-duplicate-1",
      { command: script, yield_time_ms: 250 },
      undefined,
      undefined,
      app.ctx,
    );
    assert.match(first.content[0].text, /still running as background terminal/);

    await assert.rejects(
      tool.execute(
        "call-duplicate-2",
        { command: script, yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      ),
      /already running as background terminal bt-[a-f0-9]{16}-\d+.*has not failed/is,
    );
  } finally {
    await app.shutdown();
  }
});

test("quick command returns final output without a duplicate follow-up", async () => {
  const app = harness();
  try {
    const tool = app.tools.get("bash");
    const result = await tool.execute(
      "call-quick",
      {
        command: command('process.stdout.write("quick\\n")'),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );

    // Structured details carry the terminal identity even when the
    // model-facing text does not mention it (quick completions have no id).
    assert.match(result.details?.id ?? "", /^bt-[a-f0-9]{16}-\d+$/);
    assert.equal(result.details?.status, "done");
    assert.equal(result.details?.yielded, false);
    assert.match(result.content[0].text, /stdout:\nquick/);
    assert.equal(app.messages.length, 0);
  } finally {
    await app.shutdown();
  }
});

test("foreground wait streams bounded progress updates", async () => {
  const app = harness();
  const updates: any[] = [];
  try {
    const script =
      'process.stdout.write("early\\n"); setTimeout(() => process.stdout.write("late\\n"), 300)';
    const result = await app.tools
      .get("bash")
      .execute(
        "call-progress",
        { command: command(script), yield_time_ms: 30_000 },
        undefined,
        (update: any) => updates.push(update),
        app.ctx,
      );
    assert.match(result.content[0].text, /early/);
    assert.match(result.content[0].text, /late/);
    assert.ok(
      updates.some((update) => update.content?.[0]?.text?.includes("early")),
      "received a live output update",
    );
  } finally {
    await app.shutdown();
  }
});

test("bash exposes the current Pi session environment", async () => {
  const app = harness();
  try {
    const script =
      'process.stdout.write([process.env.PI_SESSION_ID, process.env.PI_PROVIDER, process.env.PI_MODEL, process.env.PI_REASONING_LEVEL].join("|"))';
    const result = await app.tools
      .get("bash")
      .execute(
        "call-env",
        { command: command(script), yield_time_ms: 30_000 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.match(result.content[0].text, /test-session\|test-provider\|test-model\|high/);
  } finally {
    await app.shutdown();
  }
});

test("bash mirrors Pi's managed bin PATH handling", async () => {
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const previousPath = process.env[pathKey];
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-dir-"));
  const binDir = path.join(agentDir, "bin");
  const baseEntries = (previousPath ?? "")
    .split(path.delimiter)
    .filter((entry) => entry && entry !== binDir);
  const nodeDir = path.dirname(process.execPath);
  if (!baseEntries.includes(nodeDir)) baseEntries.unshift(nodeDir);
  const basePath = baseEntries.join(path.delimiter);

  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env[pathKey] = basePath;
  const app = harness();
  const inspectPath = async (toolCallId: string) => {
    const script = [
      'const path = require("node:path")',
      'const key = Object.keys(process.env).find((key) => key.toLowerCase() === "path") || "PATH"',
      `const binDir = ${JSON.stringify(binDir)}`,
      'const value = process.env[key] || ""',
      "const entries = value.split(path.delimiter).filter(Boolean)",
      "process.stdout.write(JSON.stringify({ value, count: entries.filter((entry) => entry === binDir).length }))",
    ].join(";");
    return app.tools
      .get("bash")
      .execute(
        toolCallId,
        { command: command(script), yield_time_ms: 30_000 },
        undefined,
        undefined,
        app.ctx,
      );
  };

  const assertManagedPath = (result: any, expectedPath: string) => {
    const text = result.content[0].text as string;
    if (process.platform !== "win32") {
      assert.ok(
        text.includes(`stdout:\n${JSON.stringify({ value: expectedPath, count: 1 })}`),
        text,
      );
      return;
    }

    // Git Bash prepends its own runtime directories and normalizes Windows
    // PATH entries. The managed contract is that Pi's bin directory survives
    // exactly once, not that Bash leaves the complete PATH byte-identical.
    const output = /stdout:\n({[^\n]+})/.exec(text);
    assert.ok(output, text);
    const parsed = JSON.parse(output[1]) as { value: string; count: number };
    assert.equal(parsed.count, 1, text);
    assert.equal(parsed.value.split(path.delimiter).includes(binDir), true, text);
  };

  try {
    const prependedPath = [binDir, basePath].filter(Boolean).join(path.delimiter);
    const prepended = await inspectPath("call-managed-path-prepend");
    assertManagedPath(prepended, prependedPath);

    const existingPath = [basePath, binDir].filter(Boolean).join(path.delimiter);
    process.env[pathKey] = existingPath;
    const preserved = await inspectPath("call-managed-path-preserve");
    assertManagedPath(preserved, existingPath);
  } finally {
    await app.shutdown();
    if (previousPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = previousPath;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});

test("bash preserves Pi's configured command prefix", async () => {
  const extension = createBackgroundTerminalsExtension({
    resolveShellSettings: () => ({
      commandPrefix: "export PI_PREFIX_FROM_SETTINGS=preserved",
    }),
  });
  const app = harness(extension);
  try {
    const result = await app.tools.get("bash").execute(
      "call-prefix",
      {
        command: command('process.stdout.write(process.env.PI_PREFIX_FROM_SETTINGS || "missing")'),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );
    assert.match(result.content[0].text, /stdout:\npreserved/);
  } finally {
    await app.shutdown();
  }
});

test("managed setup failure uses the foreground fallback before spawn", async () => {
  let fallbackCalls = 0;
  const extension = createBackgroundTerminalsExtension({
    createRuntime: (() => ({
      runPromise: async () => {
        throw new Error("manager unavailable");
      },
      dispose: async () => {},
    })) as any,
    resolveShellSettings: () => ({}),
    createForegroundBash: ((_cwd: string) => ({
      execute: async (_id: string, params: { command: string }) => {
        fallbackCalls++;
        return {
          content: [{ type: "text", text: `fallback: ${params.command}` }],
          details: undefined,
        };
      },
    })) as any,
  });
  const app = harness(extension);
  try {
    const result = await app.tools
      .get("bash")
      .execute("call-fallback", { command: "printf fallback" }, undefined, undefined, app.ctx);
    assert.equal(fallbackCalls, 1);
    assert.match(result.content[0].text, /Managed bash unavailable before spawn/);
    assert.match(result.content[1].text, /fallback: printf fallback/);
  } finally {
    await app.shutdown();
  }
});

test("a proven pre-spawn shell failure may use the foreground fallback", async () => {
  let fallbackCalls = 0;
  const extension = createBackgroundTerminalsExtension({
    resolveShellSettings: () => ({
      shellPath: path.join(os.tmpdir(), "definitely-missing-pi-shell"),
    }),
    createForegroundBash: ((_cwd: string) => ({
      execute: async () => {
        fallbackCalls++;
        return {
          content: [{ type: "text", text: "pre-spawn fallback ran" }],
          details: undefined,
        };
      },
    })) as any,
  });
  const app = harness(extension);
  try {
    const result = await app.tools
      .get("bash")
      .execute(
        "call-pre-spawn-fallback",
        { command: "printf fallback" },
        undefined,
        undefined,
        app.ctx,
      );
    assert.equal(fallbackCalls, 1);
    assert.match(result.content[0].text, /unavailable before spawn/);
    assert.match(result.content[1].text, /pre-spawn fallback ran/);
  } finally {
    await app.shutdown();
  }
});

test("a failed command is never retried through the fallback", async () => {
  const app = harness();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bash-once-"));
  const marker = path.join(dir, "marker");
  try {
    const script = `require("fs").appendFileSync(${JSON.stringify(marker)}, "once\\n"); process.exit(7)`;
    const result = await app.tools
      .get("bash")
      .execute(
        "call-failed",
        { command: command(script), yield_time_ms: 30_000 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /exit 7/);
    assert.equal(result.details?.status, "failed");
    assert.equal(fs.readFileSync(marker, "utf8"), "once\n");
  } finally {
    await app.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a hard timeout is reported as an unsuccessful bash call", async () => {
  const app = harness();
  try {
    const result = await app.tools.get("bash").execute(
      "call-timeout",
      {
        command: command("setInterval(() => {}, 1000)"),
        timeout: 0.1,
      },
      undefined,
      undefined,
      app.ctx,
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /timed out/i);
    assert.equal(result.details?.status, "timed_out");
  } finally {
    await app.shutdown();
  }
});

test("a yielded hard timeout sends exactly one timed-out completion", async () => {
  const app = harness();
  try {
    const result = await app.tools.get("bash").execute(
      "call-yielded-timeout",
      {
        command: command("setInterval(() => {}, 1000)"),
        timeout: 0.5,
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    assert.match(result.content[0].text, /background terminal bt-[a-f0-9]{16}-\d+/);
    assert.equal(
      await pollUntil(() => app.messages.length === 1),
      true,
      "timed-out follow-up arrived",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(app.messages.length, 1);
    assert.match(app.messages[0].message.content, /timed out after/i);
  } finally {
    await app.shutdown();
  }
});

test("failed result delivery does not write directly to the TUI terminal", async () => {
  const app = harness();
  app.ctx.mode = "tui";
  let deliveryAttempts = 0;
  (app.pi as any).sendMessage = () => {
    deliveryAttempts++;
    throw new Error("delivery unavailable");
  };
  const originalConsoleError = console.error;
  const consoleErrors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
  };

  try {
    const result = await app.tools.get("bash").execute(
      "call-delivery-failure",
      {
        command: command('setTimeout(() => console.log("later"), 500)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    assert.match(result.content[0].text, /background terminal bt-[a-f0-9]{16}-\d+/);
    assert.equal(await pollUntil(() => deliveryAttempts === 1), true, "delivery was attempted");
    assert.deepEqual(consoleErrors, []);
  } finally {
    console.error = originalConsoleError;
    await app.shutdown();
  }
});

test("yielded command returns an id then sends exactly one completion", async () => {
  const app = harness();
  try {
    const tool = app.tools.get("bash");
    const result = await tool.execute(
      "call-yielded",
      {
        command: command('setTimeout(() => console.log("later"), 500)'),
        title: "later command",
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );

    assert.match(result.content[0].text, /background terminal bt-[a-f0-9]{16}-\d+/);
    assert.match(result.content[0].text, /never sleep or poll/);
    assert.equal(
      result.details?.id,
      /background terminal (bt-[a-f0-9]{16}-\d+)/.exec(result.content[0].text)?.[1],
    );
    assert.equal(result.details?.status, "running");
    assert.equal(result.details?.yielded, true);

    assert.equal(
      await pollUntil(() => app.messages.length === 1),
      true,
      "completion follow-up arrived",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(app.messages.length, 1);
    assert.equal(app.messages[0].message.customType, "background-terminal-result");
    assert.match(app.messages[0].message.content, /exited \(exit 0\)/);
    assert.deepEqual(app.messages[0].options, {
      deliverAs: "nextTurn",
    });
  } finally {
    await app.shutdown();
  }
});

test("near-simultaneous yielded completions share one follow-up", async () => {
  const app = harness();
  try {
    const tool = app.tools.get("bash");
    const finishAt = Date.now() + 2_500;
    const results = await Promise.all(
      Array.from({ length: 3 }, (_, index) =>
        tool.execute(
          `call-batch-${index + 1}`,
          {
            command: command(
              `setTimeout(() => console.log("batch-${index + 1}"), Math.max(0, ${finishAt} - Date.now()))`,
            ),
            title: `batch command ${index + 1}`,
            yield_time_ms: 250,
          },
          undefined,
          undefined,
          app.ctx,
        ),
      ),
    );
    const ids = results.map((result) => {
      const id = /background terminal (bt-[a-f0-9]{16}-\d+)/.exec(result.content[0].text)?.[1];
      assert.ok(id, result.content[0].text);
      return id;
    });

    assert.equal(
      await pollUntil(
        () =>
          app.messages.length === 1 &&
          ids.every((id) => app.messages[0].message.content.includes(id)),
      ),
      true,
      "one follow-up contains every nearby completion",
    );
    assert.equal(app.messages.length, 1);
    assert.equal(app.messages[0].message.details.count, 3);
    assert.deepEqual([...app.messages[0].message.details.ids].sort(), [...ids].sort());
    assert.deepEqual(app.messages[0].options, {
      deliverAs: "nextTurn",
    });
  } finally {
    await app.shutdown();
  }
});

test("the widget counts only yielded terminals, not commands inside their initial wait", async () => {
  const app = harness();
  const widgets: unknown[] = [];
  app.ctx.hasUI = true;
  app.ctx.ui = {
    setWidget: (_key: string, factory: unknown) => widgets.push(factory),
    notify: () => {},
  };
  // Re-fire session_start so the extension picks up the injected ui.
  for (const handler of app.handlers.get("session_start") ?? []) {
    handler({}, app.ctx);
  }
  try {
    // A quick command's initial wait must never raise the widget.
    await app.tools
      .get("bash")
      .execute(
        "call-quick-widget",
        { command: command('process.stdout.write("quick\\n")'), yield_time_ms: 30_000 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.equal(widgets.length, 0, "widget flashed for a command still inside its initial wait");

    // A command that outlives its wait raises the widget...
    await app.tools
      .get("bash")
      .execute(
        "call-long-widget",
        { command: command("setTimeout(() => {}, 600)"), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.ok(
      await pollUntil(() => widgets.some((factory) => typeof factory === "function")),
      "widget appeared once the command yielded",
    );
    // ...and clears when the terminal settles.
    assert.ok(await pollUntil(() => widgets.at(-1) === undefined), "widget cleared on settle");
  } finally {
    await app.shutdown();
  }
});

test("Esc during the initial wait returns a running-terminal error result, not a failure", async () => {
  const app = harness();
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;
  try {
    const tool = app.tools.get("bash");
    const controller = new AbortController();
    // Abort on the first live update — provably inside the initial wait,
    // after the process spawned (an earlier abort would hit the
    // pre-spawn throwIfAborted check instead).
    const executing = tool.execute(
      "call-esc",
      {
        command: command(
          'process.stdout.write("up\\n"); setTimeout(() => console.log("still ran"), 400)',
        ),
        yield_time_ms: 30_000,
      },
      controller.signal,
      () => controller.abort(),
      app.ctx,
    );

    const result = await executing;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /continues in the background/);
    assert.equal(result.details?.status, "running");
    assert.equal(result.details?.yielded, true);
    const id = result.details?.id as string;
    assert.match(id, /^bt-/);

    // The row renders as a live terminal — not the misleading "bash failed"
    // the old text-parsing renderer produced for this exact case.
    const rendered = tool.renderResult(result, { isPartial: false, expanded: false }, theme, {
      isError: true,
    });
    assert.match(rendered.render(120).join("\n"), new RegExp(`terminal ${id} running`));

    // The process really kept running: its completion arrives as a follow-up.
    assert.equal(await pollUntil(() => app.messages.length === 1), true);
    assert.match(app.messages[0].message.content, /exited \(exit 0\)/);
    assert.match(app.messages[0].message.content, /still ran/);
  } finally {
    await app.shutdown();
  }
});

test("an Esc that lands as the command settles returns the final result exactly once", async () => {
  const { createTerminalRuntime } = await import("../src/runtime.ts");
  const { Exit } = await import("effect");
  const runtime = createTerminalRuntime();
  const controller = new AbortController();
  let calls = 0;
  // The second runPromiseExit is the initial wait. Let it observe the real
  // settlement (its waiter consumes it), then report the Esc as having won:
  // the exact interleaving where no follow-up would ever be delivered.
  const racingRuntime = new Proxy(runtime, {
    get(target, property, receiver) {
      if (property !== "runPromiseExit") return Reflect.get(target, property, receiver);
      return async (...args: Parameters<typeof runtime.runPromiseExit>) => {
        const exit = await runtime.runPromiseExit(...args);
        if (++calls !== 2) return exit;
        controller.abort();
        return Exit.interrupt();
      };
    },
  });
  const app = harness(
    createBackgroundTerminalsExtension({
      resolveShellSettings: () => ({}),
      createRuntime: () => racingRuntime,
    }),
  );
  try {
    const result = await app.tools
      .get("bash")
      .execute(
        "call-esc-race",
        { command: command('console.log("finished")'), yield_time_ms: 30_000 },
        controller.signal,
        undefined,
        app.ctx,
      );
    assert.equal(calls, 2);
    assert.equal(result.isError, undefined);
    assert.equal(result.details?.status, "done");
    assert.doesNotMatch(result.content[0].text, /continues in the background/);
    assert.match(result.content[0].text, /finished/);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(app.messages.length, 0, "the returned result is not also a follow-up");
  } finally {
    await app.shutdown();
  }
});

test("a result still in its quiet window is delivered before the run settles", async () => {
  const app = harness();
  const listing: string[] = [];
  const psCtx = { ...app.ctx, hasUI: true, ui: { notify: (text: string) => listing.push(text) } };
  const status = async () => {
    listing.length = 0;
    await app.commands.get("ps").handler("", psCtx);
    return listing.join("\n");
  };
  const beforeSettle = async (outcome: string) => {
    for (const handler of app.handlers.get("agent_before_settle") ?? []) {
      await handler({ type: "agent_before_settle", outcome }, app.ctx);
    }
  };
  try {
    const result = await app.tools
      .get("bash")
      .execute(
        "call-before-settle",
        { command: command('setTimeout(() => console.log("late"), 300)'), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    const id = result.details?.id as string;
    assert.equal(result.details?.yielded, true);
    // Settled, but still inside the 1s quiet window: nothing sent yet.
    const deadline = Date.now() + 10_000;
    while (!(await status()).includes(`${id} [done]`)) {
      assert.ok(Date.now() < deadline, "terminal settled");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(app.messages.length, 0, "quiet window still open");

    // An aborted run must not be continued with the result.
    await beforeSettle("aborted");
    assert.equal(app.messages.length, 0);

    // A run about to complete gets it now, steered into the same run.
    await beforeSettle("completed");
    assert.equal(app.messages.length, 1);
    assert.match(app.messages[0].message.content, /late/);
    assert.deepEqual(app.messages[0].options, { deliverAs: "steer", triggerTurn: true });

    // The quiet-window timer was cancelled: no duplicate later.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(app.messages.length, 1);
  } finally {
    await app.shutdown();
  }
});

test("during a run, results wait for turn_end so a terminal_wait in the batch returns them", async () => {
  const app = harness();
  const emit = async (name: string, event: object) => {
    for (const handler of app.handlers.get(name) ?? []) await handler(event, app.ctx);
  };
  try {
    await emit("agent_start", { type: "agent_start" });
    const start = (callId: string, text: string) =>
      app.tools
        .get("bash")
        .execute(
          callId,
          { command: command(`setTimeout(() => console.log("${text}"), 300)`), yield_time_ms: 250 },
          undefined,
          undefined,
          app.ctx,
        );
    const waited = await start("call-run-waited", "waited-out");
    const steered = await start("call-run-steered", "steered-out");
    const waitedId = waited.details?.id as string;
    const steeredId = steered.details?.id as string;

    // Past the quiet and maximum windows: a steer sent now would reach the
    // model only after this tool batch, so the extension keeps the results.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    assert.equal(app.messages.length, 0, "results held while the run is active");

    const wait = await app.tools
      .get("terminal_wait")
      .execute("call-run-wait", { ids: [waitedId] }, undefined, undefined, app.ctx);
    assert.equal(wait.structuredContent.settled[0].id, waitedId);
    assert.deepEqual(wait.structuredContent.alreadyReported, []);
    assert.match(wait.structuredContent.text, /waited-out/);

    // The turn boundary delivers the rest, once, as a steer.
    await emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", stopReason: "toolUse" },
      toolResults: [],
    });
    assert.equal(app.messages.length, 1);
    assert.match(app.messages[0].message.content, new RegExp(steeredId));
    assert.doesNotMatch(app.messages[0].message.content, new RegExp(waitedId));
    assert.deepEqual(app.messages[0].options, { deliverAs: "steer", triggerTurn: true });
    await emit("turn_end", {
      type: "turn_end",
      message: { role: "assistant", stopReason: "toolUse" },
      toolResults: [],
    });
    assert.equal(app.messages.length, 1);
  } finally {
    await app.shutdown();
  }
});

test("a result held during a run is delivered when the run settles without a turn_end", async () => {
  const app = harness();
  const emit = async (name: string, event: object) => {
    for (const handler of app.handlers.get(name) ?? []) await handler(event, app.ctx);
  };
  try {
    await emit("agent_start", { type: "agent_start" });
    await app.tools.get("bash").execute(
      "call-run-settle",
      {
        command: command('setTimeout(() => console.log("settle-out"), 300)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    assert.equal(app.messages.length, 0);

    await emit("agent_settled", { type: "agent_settled", aborted: false });
    assert.equal(await pollUntil(() => app.messages.length === 1), true);
    assert.match(app.messages[0].message.content, /settle-out/);
    assert.deepEqual(app.messages[0].options, { deliverAs: "nextTurn" });
  } finally {
    await app.shutdown();
  }
});

test("an idle exit never wakes the model and an in-window exit joins before_agent_start once", async () => {
  const { createTerminalRuntime } = await import("../src/runtime.ts");
  const { TerminalManager } = await import("../src/manager.ts");
  const runtime = createTerminalRuntime();
  const app = harness(
    createBackgroundTerminalsExtension({
      resolveShellSettings: () => ({}),
      createRuntime: () => runtime,
    }),
  );
  const emit = async (type: string, fields = {}) => {
    const replies = [];
    for (const handler of app.handlers.get(type) ?? []) {
      const reply = await handler({ type, ...fields }, app.ctx);
      if (reply?.message) replies.push(reply.message);
    }
    return replies;
  };
  try {
    const manager = await runtime.runPromise(TerminalManager);
    // Start a server-like command during a run, then let the run finish cleanly.
    await emit("agent_start");
    const idleExit = await app.tools.get("bash").execute(
      "call-idle-server",
      {
        command: command("setTimeout(() => process.exit(1), 500)"),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    assert.equal(idleExit.details?.yielded, true);
    await emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
    await emit("agent_before_settle", { outcome: "completed" });
    await emit("agent_settled", { aborted: false });

    // Exiting after settlement queues for nextTurn instead of triggering a new turn.
    assert.equal(await pollUntil(() => app.messages.length === 1), true);
    assert.match(app.messages[0].message.content, /exited \(exit 1\)/);
    assert.deepEqual(app.messages[0].options, { deliverAs: "nextTurn" });

    // If a user prompt starts while a new idle exit is still in its 1s quiet
    // window, before_agent_start includes it once and cancels the timer.
    const quickPrompt = await app.tools.get("bash").execute(
      "call-idle-in-window",
      {
        command: command('setTimeout(() => console.log("in-window"), 400)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const id = quickPrompt.details?.id as string;
    assert.ok(await pollUntil(() => manager.view.get(id)?.status === "done"));
    assert.equal(app.messages.length, 1, "still inside quiet window");

    const injected = await emit("before_agent_start", { messageType: "user" });
    assert.equal(injected.length, 1);
    assert.match(injected[0].content, /in-window/);

    await new Promise((resolve) => setTimeout(resolve, 1_300));
    assert.equal(app.messages.length, 1, "quiet-window timer was cancelled with no duplicate");
  } finally {
    await app.shutdown();
  }
});

test("interrupt holds pending and late results until the next user prompt, even across a custom run", async () => {
  const { createTerminalRuntime } = await import("../src/runtime.ts");
  const { TerminalManager } = await import("../src/manager.ts");
  const runtime = createTerminalRuntime();
  const app = harness(
    createBackgroundTerminalsExtension({
      resolveShellSettings: () => ({}),
      createRuntime: () => runtime,
    }),
  );
  const emit = async (type: string, fields = {}) => {
    const replies = [];
    for (const handler of app.handlers.get(type) ?? []) {
      const reply = await handler({ type, ...fields }, app.ctx);
      if (reply?.message) replies.push(reply.message);
    }
    return replies;
  };
  const start = async (label: string) => {
    const result = await app.tools
      .get("bash")
      .execute(
        label,
        { command: command(`setTimeout(() => console.log("${label}"), 400)`), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.equal(result.details.yielded, true);
    return result.details.id as string;
  };
  try {
    const manager = await runtime.runPromise(TerminalManager);
    await emit("agent_start");
    const early = await start("early");
    assert.ok(await pollUntil(() => manager.view.get(early)?.status === "done"));
    const late = await start("late");
    app.ctx.signal = AbortSignal.abort();
    await emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
    await emit("agent_settled", { aborted: true });
    app.ctx.signal = undefined;
    assert.ok(await pollUntil(() => manager.view.get(late)?.status === "done"));
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    assert.equal(app.messages.length, 0, "neither result wakes the interrupted agent");

    assert.deepEqual(await emit("before_agent_start", { messageType: "custom" }), []);
    await emit("agent_start");
    await emit("turn_end", { message: { role: "assistant", stopReason: "stop" } });
    await emit("agent_before_settle", { outcome: "completed" });
    await emit("agent_settled", { aborted: false });
    assert.equal(app.messages.length, 0);

    const messages = await emit("before_agent_start", { messageType: "user" });
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].details.ids, [early, late]);
    assert.deepEqual(await emit("before_agent_start", { messageType: "user" }), []);
    await start("resumed");
    assert.ok(await pollUntil(() => app.messages.length === 1));
    assert.match(app.messages[0].message.content, /resumed/);
    assert.deepEqual(app.messages[0].options, { deliverAs: "nextTurn" });
  } finally {
    await app.shutdown();
  }
});

test("terminal_wait returns a settled result once and delivers no follow-up", async () => {
  const app = harness();
  try {
    const result = await app.tools.get("bash").execute(
      "call-wait-source",
      {
        command: command('setTimeout(() => console.log("done"), 600)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    assert.equal(result.details?.yielded, true);

    const waited = await app.tools
      .get("terminal_wait")
      .execute("call-wait", {}, undefined, undefined, app.ctx);
    assert.match(waited.content[0].text, /exited \(exit 0\)/);
    assert.match(waited.content[0].text, /done/);
    assert.equal(waited.details?.settled?.[0]?.id, result.details?.id);

    await new Promise((resolve) => setTimeout(resolve, 1_600));
    assert.equal(app.messages.length, 0, "consumed settlement is not also delivered");
  } finally {
    await app.shutdown();
  }
});

test("terminal_wait times out with still-running lines; the exit is delivered later", async () => {
  const app = harness();
  try {
    await app.tools.get("bash").execute(
      "call-wait-timeout-source",
      {
        command: command('setTimeout(() => console.log("late-done"), 1_500)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );

    const waited = await app.tools
      .get("terminal_wait")
      .execute("call-wait-timeout", { timeout: 1 }, undefined, undefined, app.ctx);
    assert.match(waited.content[0].text, /No background terminal exited within 1s/);
    assert.match(waited.content[0].text, /Still running: bt-/);
    assert.equal(waited.details?.settled?.length, 0);
    assert.equal(waited.details?.running?.length, 1);

    // The wait consumed nothing: the exit arrives as a normal follow-up.
    assert.equal(
      await pollUntil(() => app.messages.length === 1, 8_000),
      true,
      "unsettled terminal reported on exit",
    );
    assert.match(app.messages[0].message.content, /exited \(exit 0\)/);
    assert.deepEqual(app.messages[0].options, { deliverAs: "nextTurn" });
  } finally {
    await app.shutdown();
  }
});

test("terminal_wait returns a queued result whose delivery failed", async () => {
  const app = harness();
  app.ctx.mode = "tui";
  (app.pi as any).sendMessage = () => {
    throw new Error("delivery unavailable");
  };
  try {
    await app.tools.get("bash").execute(
      "call-wait-pending-source",
      {
        command: command('setTimeout(() => console.log("pending-done"), 400)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    // Let the terminal settle and the delivery attempt fail, leaving the
    // result queued in the delivery map.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const waited = await app.tools
      .get("terminal_wait")
      .execute("call-wait-pending", {}, undefined, undefined, app.ctx);
    assert.match(waited.content[0].text, /exited \(exit 0\)/);
    assert.match(waited.content[0].text, /pending-done/);
  } finally {
    await app.shutdown();
  }
});

test("a queued result still reports the other running terminals", async () => {
  const app = harness();
  app.ctx.mode = "tui";
  (app.pi as any).sendMessage = () => {
    throw new Error("delivery unavailable");
  };
  try {
    // One terminal settles into the delivery queue; another keeps running.
    await app.tools.get("bash").execute(
      "call-queued-fast",
      {
        command: command('setTimeout(() => console.log("queued-done"), 400)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const slow = await app.tools
      .get("bash")
      .execute(
        "call-queued-slow",
        { command: command("setInterval(() => {}, 1000)"), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    // Omitting ids targets every running background terminal, so returning the
    // queued result must not claim nothing is left while `slow` still runs.
    const waited = await app.tools
      .get("terminal_wait")
      .execute("call-queued-wait", {}, undefined, undefined, app.ctx);
    assert.match(waited.content[0].text, /queued-done/);
    assert.deepEqual(waited.structuredContent.running, [slow.details?.id]);
    assert.match(waited.content[0].text, /Still running/);
  } finally {
    await app.shutdown();
  }
});

test("an Esc during terminal_wait does not discard the settlement it consumed", async () => {
  const app = harness();
  app.ctx.mode = "tui";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-abort-race-"));
  try {
    // The command writes a sentinel and exits immediately after it, so the
    // test can abort at a known point instead of guessing a delay.
    const ready = path.join(dir, "ready");
    const started = await app.tools.get("bash").execute(
      "call-abort-src",
      {
        command: command(
          `require('node:fs').writeFileSync(${JSON.stringify(ready)}, "1"); setTimeout(() => console.log("abort-race-done"), 300)`,
        ),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const id = started.details?.id as string;
    assert.equal(started.details?.yielded, true);

    const controller = new AbortController();
    const waiting = app.tools
      .get("terminal_wait")
      .execute("call-abort-wait", { ids: [id] }, controller.signal, undefined, app.ctx);

    // Abort as the command settles: a registered waiter marks the settlement
    // consumed before onSettled runs, so an abort in that window could
    // suppress the follow-up while the wait itself also fails — losing the
    // result outright. Both sides of the race are legal here; what must hold
    // is that the result reaches the model exactly once.
    while (!fs.existsSync(ready)) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    const outcome = await waiting.then(
      (result: any) => ({ kind: "resolved" as const, result }),
      () => ({ kind: "rejected" as const }),
    );

    const inline =
      outcome.kind === "resolved" &&
      (outcome.result.content[0]?.text ?? "").includes("abort-race-done");
    const delivered = () =>
      app.messages.some((entry) => JSON.stringify(entry.message ?? {}).includes("abort-race-done"));
    if (!inline) {
      // Interrupted before it could return the result: the settlement it
      // consumed must still arrive as a follow-up message.
      assert.ok(
        await pollUntil(delivered, 10_000),
        "the settlement consumed by the aborted wait must still be delivered",
      );
    }
    // Exactly once: the inline result must not also arrive as a follow-up.
    assert.equal(
      delivered(),
      !inline,
      inline
        ? "an inline result must not also be delivered as a follow-up"
        : "the result must be delivered",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await app.shutdown();
  }
});

test("terminal_wait with nothing running and nothing pending errors", async () => {
  const app = harness();
  try {
    await assert.rejects(
      app.tools.get("terminal_wait").execute("call-wait-none", {}, undefined, undefined, app.ctx),
      /nothing to wait for/,
    );
    // An empty ids list behaves like omission.
    await assert.rejects(
      app.tools
        .get("terminal_wait")
        .execute("call-wait-empty-ids", { ids: [] }, undefined, undefined, app.ctx),
      /nothing to wait for/,
    );
  } finally {
    await app.shutdown();
  }
});

test("terminal_stop kills a running terminal with no completion message", async () => {
  const app = harness();
  try {
    const result = await app.tools.get("bash").execute(
      "call-stop-source",
      {
        command: command("setInterval(() => {}, 1000)"),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const id = result.details?.id as string;
    assert.equal(result.details?.yielded, true);

    const stopped = await app.tools
      .get("terminal_stop")
      .execute("call-stop", { id }, undefined, undefined, app.ctx);
    assert.match(stopped.content[0].text, new RegExp(`Stopped ${id}`));
    assert.equal(stopped.details?.status, "killed");

    await new Promise((resolve) => setTimeout(resolve, 1_600));
    assert.equal(app.messages.length, 0, "a consumed stop sends no completion");

    // Stopping an already-settled terminal reports the earlier exit.
    const again = await app.tools
      .get("terminal_stop")
      .execute("call-stop-again", { id }, undefined, undefined, app.ctx);
    assert.match(again.content[0].text, /was killed; nothing to stop/);

    await assert.rejects(
      app.tools
        .get("terminal_stop")
        .execute(
          "call-stop-unknown",
          { id: "bt-0000000000000000-9" },
          undefined,
          undefined,
          app.ctx,
        ),
      /Unknown terminal id/,
    );
  } finally {
    await app.shutdown();
  }
});

test("a /ps stop is delivered with the next user turn instead of waking the model", async () => {
  const { createTerminalRuntime } = await import("../src/runtime.ts");
  const { TerminalManager } = await import("../src/manager.ts");
  const runtime = createTerminalRuntime();
  const app = harness(
    createBackgroundTerminalsExtension({
      resolveShellSettings: () => ({}),
      createRuntime: () => runtime,
    }),
  );
  try {
    const manager = await runtime.runPromise(TerminalManager);
    const result = await app.tools.get("bash").execute(
      "call-ps-stop-source",
      {
        command: command("setInterval(() => {}, 1000)"),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const id = result.details?.id as string;
    assert.equal(result.details?.yielded, true);

    manager.view.requestKill(id);
    assert.equal(await pollUntil(() => app.messages.length === 1), true, "kill follow-up arrived");
    assert.match(app.messages[0].message.content, /was killed/);
    assert.deepEqual(app.messages[0].options, { deliverAs: "nextTurn" });
  } finally {
    await app.shutdown();
  }
});

test("a plain sleep is refused while a background terminal runs, allowed otherwise", async () => {
  const app = harness();
  try {
    await app.tools.get("bash").execute(
      "call-sleep-guard-source",
      {
        command: command("setInterval(() => {}, 1000)"),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    await assert.rejects(
      app.tools
        .get("bash")
        .execute("call-sleep-blocked", { command: "sleep 30" }, undefined, undefined, app.ctx),
      /terminal_wait[\s\S]*until curl/,
    );
    // A short sleep is legitimate work and runs normally even while a
    // terminal runs.
    const short = await app.tools
      .get("bash")
      .execute("call-sleep-short", { command: "sleep 1" }, undefined, undefined, app.ctx);
    assert.equal(short.details?.status, "done");

    // With nothing running, the same shape executes normally.
    const free = harness();
    try {
      const slept = await free.tools
        .get("bash")
        .execute(
          "call-sleep-free",
          { command: "sleep 0.1", yield_time_ms: 30_000 },
          undefined,
          undefined,
          free.ctx,
        );
      assert.equal(slept.details?.status, "done");
    } finally {
      await free.shutdown();
    }
  } finally {
    await app.shutdown();
  }
});

/** Fire the extension's tool_call handlers as Code Mode's nested call does. */
function markNested(app: ReturnType<typeof harness>, toolCallId: string, toolName: string) {
  for (const handler of app.handlers.get("tool_call") ?? []) {
    handler(
      { type: "tool_call", toolCallId, toolName, input: {}, parentToolCallId: "script" },
      app.ctx,
    );
  }
}

test("a Code Mode bash call returns final output before its default deadline", async () => {
  const app = harness();
  try {
    markNested(app, "script/1", "bash");
    const nested = await app.tools
      .get("bash")
      .execute(
        "script/1",
        { command: command('setTimeout(() => console.log("nested-done"), 1_500)') },
        undefined,
        undefined,
        app.ctx,
      );
    assert.equal(nested.details?.status, "done");
    assert.equal(nested.details?.yielded, false);
    assert.equal(nested.structuredContent.exit_code, 0);
    assert.match(nested.structuredContent.output, /nested-done/);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(app.messages.length, 0, "the script got the result, so no follow-up");

    // A top-level call still yields.
    const top = await app.tools
      .get("bash")
      .execute(
        "call-top-yield",
        { command: command("setTimeout(() => {}, 1_500)"), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.equal(top.details?.status, "running");
    assert.match(top.content[0].text, /after a later tool call — keep working/);
  } finally {
    await app.shutdown();
  }
});

test("Code Mode default deadline rejects with a usable ID and keeps the command alive", async () => {
  const app = harness(
    createBackgroundTerminalsExtension({ resolveShellSettings: () => ({}), codeModeWaitMs: 250 }),
  );
  try {
    markNested(app, "script/1", "bash");
    const id = await app.tools
      .get("bash")
      .execute(
        "script/1",
        {
          command: command('setTimeout(()=>console.log("completed once"),1100)'),
          timeout: 15,
        },
        undefined,
        undefined,
        app.ctx,
      )
      .then(
        () => assert.fail("partial output must never look like a final result"),
        (error: Error) => {
          assert.match(error.message, /Code Mode wait expired.*terminal_wait.*terminal_stop/);
          return error.message.match(/bt-[a-f0-9]+-\d+/)?.[0];
        },
      );
    assert.ok(id);
    const waited = await app.tools
      .get("terminal_wait")
      .execute("collect", { ids: [id] }, undefined, undefined, app.ctx);
    assert.match(waited.structuredContent.text, /completed once/);
    assert.equal(waited.structuredContent.settled[0].status, "done");
  } finally {
    await app.shutdown();
  }
});

test("overlapping waits claim an exit once", async () => {
  const app = harness();
  try {
    const started = await app.tools.get("bash").execute(
      "source",
      {
        command: command('setTimeout(()=>console.log("only-once"),1000)'),
        yield_time_ms: 250,
        timeout: 15,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const id = started.structuredContent.terminal_id;
    const results = await Promise.all(
      ["first", "second"].map(
        async (name) =>
          (
            await app.tools
              .get("terminal_wait")
              .execute(name, { ids: [id] }, undefined, undefined, app.ctx)
          ).structuredContent,
      ),
    );
    assert.deepEqual(
      results.flatMap((r) => r.settled).map((r) => r.id),
      [id],
    );
    assert.deepEqual(
      results.flatMap((r) => r.alreadyReported),
      [id],
    );
    assert.equal(results.filter((r) => r.text.includes("only-once")).length, 1);
    assert.equal(app.messages.length, 0);
  } finally {
    await app.shutdown();
  }
});

test("Code Mode includes paths of files changed during a foreground command", async () => {
  const app = harness();
  try {
    markNested(app, "script/1", "bash");
    let changed: Promise<void> | undefined;
    const result = await app.tools.get("bash").execute(
      "script/1",
      {
        command: command('setTimeout(()=>console.log("done"),500)'),
        timeout: 15,
      },
      undefined,
      () => {
        changed ??= emitToolResult(app, "edit", "src/touched.ts");
      },
      app.ctx,
    );
    await changed;
    assert.deepEqual(result.structuredContent.changed_files, ["src/touched.ts"]);
  } finally {
    await app.shutdown();
  }
});

test("Code Mode can request a background terminal and collect its result once", async () => {
  const app = harness();
  try {
    markNested(app, "script/1", "bash");
    const started = await app.tools.get("bash").execute(
      "script/1",
      {
        command: command('setTimeout(() => console.log("late-output"), 1_000)'),
        yield_time_ms: 250,
        timeout: 15,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const { status, terminal_id: id } = started.structuredContent;
    assert.equal(status, "running");
    assert.equal(typeof id, "string");
    assert.equal("exit_code" in started.structuredContent, false);

    const wait = app.tools.get("terminal_wait");
    const result = await wait.execute("script/2", { ids: [id] }, undefined, undefined, app.ctx);
    assert.equal(result.structuredContent.settled[0].id, id);
    assert.equal(result.structuredContent.settled[0].exitCode, 0);
    assert.match(result.structuredContent.text, /late-output/);
    const again = await wait.execute("script/3", { ids: [id] }, undefined, undefined, app.ctx);
    assert.deepEqual(again.structuredContent.settled, []);
    assert.deepEqual(again.structuredContent.alreadyReported, [id]);
    assert.equal(app.messages.length, 0);
  } finally {
    await app.shutdown();
  }
});

test("bash returns structuredContent on every managed result for Code Mode scripts", async () => {
  const app = harness();
  try {
    const bash = app.tools.get("bash");

    const ok = await bash.execute(
      "sc-ok",
      { command: command("process.stdout.write('hi\\n')"), yield_time_ms: 30_000 },
      undefined,
      undefined,
      app.ctx,
    );
    assert.equal(ok.isError, undefined);
    const okSc = ok.structuredContent as Record<string, unknown>;
    assert.equal(okSc.output, "hi\n");
    assert.equal(okSc.truncated, false);
    assert.equal(okSc.exit_code, 0);
    assert.equal(okSc.status, "done");
    assert.equal(okSc.terminal_id, ok.details?.id);
    assert.equal(typeof okSc.wall_time_seconds, "number");
    assert.ok((okSc.wall_time_seconds as number) >= 0);

    const bad = await bash.execute(
      "sc-bad",
      {
        command: command(
          "process.stdout.write('out\\n');process.stderr.write('err\\n');process.exit(3)",
        ),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );
    assert.equal(bad.isError, true);
    const badSc = bad.structuredContent as Record<string, unknown>;
    assert.equal(badSc.exit_code, 3);
    assert.equal(badSc.status, "failed");
    assert.equal(badSc.output, "out\nerr\n");

    const yielded = await bash.execute(
      "sc-yield",
      { command: command("setTimeout(() => {}, 1_500)"), yield_time_ms: 250 },
      undefined,
      undefined,
      app.ctx,
    );
    const yieldSc = yielded.structuredContent as Record<string, unknown>;
    assert.equal(yieldSc.status, "running");
    assert.equal("exit_code" in yieldSc, false);
    assert.equal(yieldSc.terminal_id, yielded.details?.id);

    const timedOut = await bash.execute(
      "sc-timeout",
      { command: command("setTimeout(() => {}, 60_000)"), timeout: 1, yield_time_ms: 30_000 },
      undefined,
      undefined,
      app.ctx,
    );
    assert.equal(timedOut.isError, true);
    const timeoutSc = timedOut.structuredContent as Record<string, unknown>;
    assert.equal(timeoutSc.status, "timed_out");
    assert.equal("exit_code" in timeoutSc, false);

    const controller = new AbortController();
    const pending = bash.execute(
      "sc-esc",
      { command: command("setTimeout(() => {}, 60_000)"), yield_time_ms: 30_000 },
      controller.signal,
      undefined,
      app.ctx,
    );
    setTimeout(() => controller.abort(), 100);
    const esc = await pending;
    assert.equal(esc.isError, true);
    const escSc = esc.structuredContent as Record<string, unknown>;
    assert.equal(escSc.status, "running");
    assert.equal("exit_code" in escSc, false);

    const big = await bash.execute(
      "sc-big",
      {
        command: command("process.stdout.write('x'.repeat(3 * 1024 * 1024))"),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const bigSc = big.structuredContent as Record<string, unknown>;
    assert.equal(bigSc.truncated, true);
    assert.match(bigSc.output as string, /bytes omitted/);
    // Pi's documented contract for scripts is 1 MiB in equal halves, not the
    // 64 KiB the settled in-memory view is compacted to for the model.
    const outputBytes = Buffer.byteLength(bigSc.output as string);
    assert.ok(outputBytes <= 1024 * 1024 && outputBytes >= 1024 * 1024 - 64);
    // As in Pi's built-in bash, a truncated result names the full log.
    assert.equal(fs.statSync(bigSc.full_output_path as string).size, 3 * 1024 * 1024);
    assert.equal("full_stderr_path" in bigSc, false);
  } finally {
    await app.shutdown();
  }
});

test("output that literally says bytes omitted is not marked truncated", async () => {
  const app = harness();
  try {
    // Well under the 1 MiB budget: the phrase is content, not a marker.
    const result = await app.tools.get("bash").execute(
      "sc-marker-phrase",
      {
        command: command("process.stdout.write('bytes omitted is just text here '.repeat(1500))"),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const sc = result.structuredContent as Record<string, unknown>;
    assert.equal(sc.truncated, false, "complete output must not read as truncated");
    assert.equal("full_output_path" in sc, false);
    const output = sc.output as string;
    assert.ok(output.length > 1000);
    assert.ok(output.includes("bytes omitted"), "the phrase is present");
    assert.equal(output.endsWith("..."), false, "no truncation marker appended");
  } finally {
    await app.shutdown();
  }
});

test("the 1 MiB structured cap covers stdout and stderr together", async () => {
  const app = harness();
  try {
    // Both streams over the cap: separate per-stream budgets would return
    // ~2 MiB, doubling the payload and the Code Mode context cost.
    const chunk = 700 * 1024;
    const result = await app.tools.get("bash").execute(
      "sc-two-streams",
      {
        command: command(
          `process.stdout.write('o'.repeat(${chunk})); process.stderr.write('e'.repeat(${chunk}));`,
        ),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const sc = result.structuredContent as Record<string, unknown>;
    const output = sc.output as string;
    assert.equal(sc.truncated, true);
    assert.ok(
      Buffer.byteLength(output) <= 1024 * 1024,
      `output must stay within the 1 MiB budget, got ${Buffer.byteLength(output)}`,
    );
    // stderr still reaches the script, named rather than silently dropped.
    assert.match(output, /bytes omitted/);
    assert.equal(fs.statSync(sc.full_stderr_path as string).size, chunk);
    assert.equal("full_output_path" in sc, false, "stdout fit in the budget");
  } finally {
    await app.shutdown();
  }
});

test("structured bash output keeps 1 MiB in equal halves for scripts", async () => {
  const app = harness();
  try {
    // A line-aligned stream with distinguishable ends, so the halves can be
    // checked against the bytes the command actually wrote.
    const bytes = 3 * 1024 * 1024;
    const result = await app.tools.get("bash").execute(
      "sc-halves",
      {
        command: command(
          `const n = ${bytes}; process.stdout.write('A'.repeat(n / 2)); process.stdout.write('B'.repeat(n / 2));`,
        ),
        yield_time_ms: 30_000,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const sc = result.structuredContent as Record<string, unknown>;
    const output = sc.output as string;
    const match = /^([\s\S]*?)\n\n\[\.\.\. (\d+) bytes omitted \.\.\.\]\n\n([\s\S]*)$/.exec(output);
    assert.ok(match, "output has an omission marker");
    const [, headPart, omitted, tailPart] = match;
    assert.equal(sc.truncated, true);
    assert.equal(
      headPart!.length,
      tailPart!.length,
      "the two sides share the available bytes equally",
    );
    assert.ok(headPart!.length >= 512 * 1024 - 32);
    assert.ok(Buffer.byteLength(output) <= 1024 * 1024, "including the omission marker");
    assert.ok(headPart!.startsWith("A"), "head starts at the beginning");
    assert.ok(tailPart!.endsWith("B"), "tail ends at the end");
    // The marker states exactly how many bytes were dropped.
    assert.equal(Number(omitted), bytes - headPart!.length - tailPart!.length);
  } finally {
    await app.shutdown();
  }
});

test("terminal_wait exposes structuredContent, including on a failed terminal", async () => {
  const app = harness();
  try {
    const ok = await app.tools.get("bash").execute(
      "call-wait-structured-ok",
      {
        command: command('setTimeout(() => console.log("struct-done"), 400)'),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );
    const bad = await app.tools.get("bash").execute(
      "call-wait-structured-bad",
      {
        command: command("setTimeout(() => process.exit(7), 400)"),
        yield_time_ms: 250,
      },
      undefined,
      undefined,
      app.ctx,
    );

    const okWait = await app.tools
      .get("terminal_wait")
      .execute("call-wait-struct-ok", { ids: [ok.details?.id] }, undefined, undefined, app.ctx);
    assert.equal(okWait.isError, undefined);
    assert.equal(okWait.structuredContent.settled[0].id, ok.details?.id);
    assert.equal(okWait.structuredContent.settled[0].status, "done");
    assert.equal(okWait.structuredContent.settled[0].exitCode, 0);
    assert.equal("signal" in okWait.structuredContent.settled[0], false);
    assert.deepEqual(okWait.structuredContent.running, []);
    assert.deepEqual(okWait.structuredContent.alreadyReported, []);
    assert.match(okWait.structuredContent.text, /struct-done/);

    const badWait = await app.tools
      .get("terminal_wait")
      .execute("call-wait-struct-bad", { ids: [bad.details?.id] }, undefined, undefined, app.ctx);
    // A failing terminal is still an error result, but with structuredContent
    // a code-mode script can read the failure instead of getting a rejection.
    assert.equal(badWait.isError, true);
    assert.equal(badWait.structuredContent.settled[0].status, "failed");
    assert.equal(badWait.structuredContent.settled[0].exitCode, 7);
  } finally {
    await app.shutdown();
  }
});

/** Fire tool_result like pi does after a real edit/write call. */
async function emitToolResult(
  app: ReturnType<typeof harness>,
  toolName: "edit" | "write",
  filePath: string,
  isError = false,
) {
  for (const handler of app.handlers.get("tool_result") ?? []) {
    await handler(
      {
        type: "tool_result",
        toolCallId: `call-${toolName}-${filePath}`,
        toolName,
        input: { path: filePath },
        content: [{ type: "text", text: isError ? "no match" : "ok" }],
        isError,
      },
      app.ctx,
    );
  }
}

test("completion notes files edited through tool_result while the command ran", async () => {
  const app = harness();
  try {
    const started = await app.tools
      .get("bash")
      .execute(
        "call-change-start",
        { command: command("setTimeout(() => process.exit(0), 700)"), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    const id: string = started.details?.id;
    assert.equal(started.details?.yielded, true);

    // A successful edit inside the command's cwd, given relative to ctx.cwd
    // as the model writes it.
    await emitToolResult(app, "edit", "src/touched.ts");
    // A failed edit and a write outside the cwd must not appear.
    await emitToolResult(app, "edit", path.join(app.ctx.cwd, "src", "failed.ts"), true);
    await emitToolResult(app, "write", path.join(os.tmpdir(), "elsewhere.md"));

    const waited = await app.tools
      .get("terminal_wait")
      .execute("call-change-wait", { ids: [id] }, undefined, undefined, app.ctx);
    const text: string = waited.content[0].text;
    assert.match(text, /Changed while this command ran: src\/touched\.ts\./);
    assert.match(text, /may not reflect those changes/);
    assert.doesNotMatch(text, /failed\.ts|elsewhere\.md/);
  } finally {
    await app.shutdown();
  }
});

test("the proactive completion message carries the same note", async () => {
  const app = harness();
  try {
    const started = await app.tools
      .get("bash")
      .execute(
        "call-push-start",
        { command: command("setTimeout(() => process.exit(0), 600)"), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    assert.equal(started.details?.yielded, true);

    await emitToolResult(app, "write", path.join(app.ctx.cwd, "README.md"));

    assert.ok(
      await pollUntil(() => app.messages.length > 0, 10_000),
      "completion message was delivered",
    );
    assert.match(app.messages[0].message.content, /Changed while this command ran: README\.md/);
  } finally {
    await app.shutdown();
  }
});

test("a change survives a new agent run while its command still runs", async () => {
  // A command can start in one agent run and settle in a later one: another
  // terminal's result or a user prompt starts a run in between.
  const app = harness();
  try {
    const started = await app.tools
      .get("bash")
      .execute(
        "call-span-start",
        { command: command("setTimeout(() => process.exit(0), 600)"), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    const id: string = started.details?.id;
    await emitToolResult(app, "write", path.join(app.ctx.cwd, "README.md"));
    for (const handler of app.handlers.get("agent_start") ?? []) {
      await handler({ type: "agent_start" }, app.ctx);
    }

    const waited = await app.tools
      .get("terminal_wait")
      .execute("call-span-wait", { ids: [id] }, undefined, undefined, app.ctx);
    assert.match(waited.content[0].text, /Changed while this command ran: README\.md/);
  } finally {
    await app.shutdown();
  }
});

test("a write before any command runs is not attributed to a later one", async () => {
  const app = harness();
  try {
    await emitToolResult(app, "write", path.join(app.ctx.cwd, "README.md"));
    const started = await app.tools
      .get("bash")
      .execute(
        "call-before-start",
        { command: command("setTimeout(() => process.exit(0), 600)"), yield_time_ms: 250 },
        undefined,
        undefined,
        app.ctx,
      );
    const waited = await app.tools
      .get("terminal_wait")
      .execute("call-before-wait", { ids: [started.details?.id] }, undefined, undefined, app.ctx);
    assert.doesNotMatch(waited.content[0].text, /Changed while this command/);
  } finally {
    await app.shutdown();
  }
});
