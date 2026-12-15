import * as fs from "node:fs";
import * as path from "node:path";
import {
  createBashToolDefinition,
  getAgentDir,
  SettingsManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { TerminalSnapshot } from "../domain.ts";
import { runTool } from "../runtime.ts";
import type { ToolContext } from "./context.ts";
import { SpawnError, type TerminalStatus } from "../domain.ts";
import { plainSleepSeconds, isStateOnlyCommand } from "../command-shape.ts";
import {
  DEFAULT_YIELD_TIME_MS,
  CODE_MODE_WAIT_MS,
  MAX_RUNTIME_TIMEOUT_SECONDS,
  PLAIN_SLEEP_GUARD_MIN_SECONDS,
} from "../constants.ts";
import type { SettlementWaitResult, TerminalManagerShape } from "../manager.ts";
import {
  TERMINAL_ERRORS,
  foregroundFallbackWarning,
  sleepWhileRunningError,
  stateOnlyCommandError,
  BASH_PARAMETER_DESCRIPTIONS,
  BASH_PROMPT_SNIPPET,
  BASH_TOOL_DESCRIPTION,
  buildBashProgress,
  buildBashResult,
  deriveCommandTitle,
  BASH_OUTPUT_FIELD_DESCRIPTIONS,
} from "../prompt.ts";
import type { TerminalRuntime } from "../runtime.ts";
import { sanitizeText } from "../ui/output-view.ts";
import { bashStructuredContent } from "../structured-output.ts";

const UPDATE_THROTTLE_MS = 100;
const SESSION_ENV_KEYS = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
] as const;
const BASH_OUTPUT_SCHEMA = Type.Object({
  output: Type.String({ description: BASH_OUTPUT_FIELD_DESCRIPTIONS.output }),
  changed_files: Type.Optional(
    Type.Array(Type.String(), { description: BASH_OUTPUT_FIELD_DESCRIPTIONS.changed_files }),
  ),
  truncated: Type.Boolean({ description: BASH_OUTPUT_FIELD_DESCRIPTIONS.truncated }),
  full_output_path: Type.Optional(
    Type.String({ description: BASH_OUTPUT_FIELD_DESCRIPTIONS.full_output_path }),
  ),
  full_stderr_path: Type.Optional(
    Type.String({ description: BASH_OUTPUT_FIELD_DESCRIPTIONS.full_stderr_path }),
  ),
  exit_code: Type.Optional(Type.Integer({ description: BASH_OUTPUT_FIELD_DESCRIPTIONS.exit_code })),
  wall_time_seconds: Type.Number({
    description: BASH_OUTPUT_FIELD_DESCRIPTIONS.wall_time_seconds,
  }),
  terminal_id: Type.Optional(
    Type.String({ description: BASH_OUTPUT_FIELD_DESCRIPTIONS.terminal_id }),
  ),
  status: Type.Optional(
    Type.Union(
      [
        Type.Literal("running"),
        Type.Literal("done"),
        Type.Literal("failed"),
        Type.Literal("timed_out"),
        Type.Literal("killed"),
      ],
      { description: BASH_OUTPUT_FIELD_DESCRIPTIONS.status },
    ),
  ),
});

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "done",
  "failed",
  "timed_out",
  "killed",
]);

/** Structured state carried on every managed bash result. The renderer reads
 * this instead of parsing the model-facing text (which mislabels an Esc-
 * aborted wait as a failure, or a cwd named "killed" as a kill). */
interface BashResultDetails {
  readonly id: string;
  readonly status: TerminalStatus;
  /** True once the command outlived its initial wait and became a background
   * terminal — only then does the result collapse to the compact /ps row. */
  readonly yielded: boolean;
}

function bashDetails(value: unknown): BashResultDetails | undefined {
  const candidate = value as Partial<BashResultDetails> | undefined;
  if (
    typeof candidate?.id === "string" &&
    typeof candidate.status === "string" &&
    TERMINAL_STATUSES.has(candidate.status)
  ) {
    return {
      id: candidate.id,
      status: candidate.status as TerminalStatus,
      yielded: candidate.yielded === true,
    };
  }
  return undefined;
}
function quickOutputPreview(text: string, maxLines: number, full = false) {
  const stdoutAt = text.indexOf("\n\nstdout:");
  const stderrAt = text.indexOf("\n\nstderr:");
  const starts = [stdoutAt, stderrAt].filter((at) => at >= 0);
  if (starts.length === 0) return [];

  const output = sanitizeText(text.slice(Math.min(...starts) + 2));
  const lines = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        !/^\[(?:stdout|stderr) bounded head\+tail:/i.test(line) && line !== "stdout: (empty)",
    )
    .map((line) => (full || line.length <= 240 ? line : `${line.slice(0, 237)}...`));
  while (lines[0] === "") lines.shift();
  while (lines.at(-1) === "") lines.pop();
  if (lines.length <= maxLines) return lines;

  const headCount = Math.min(2, Math.floor(maxLines / 2));
  const tailCount = Math.max(1, maxLines - headCount - 1);
  return [
    ...lines.slice(0, headCount),
    `... ${lines.length - headCount - tailCount} preview lines omitted ...`,
    ...lines.slice(-tailCount),
  ];
}

function getPiShellEnv(): NodeJS.ProcessEnv {
  // Mirrors Pi's internal getShellEnv(), which is not exported from the
  // package root. Keep Pi-managed tools such as fd and rg visible to Bash.
  const binDir = path.join(getAgentDir(), "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const hasBinDir = currentPath.split(path.delimiter).filter(Boolean).includes(binDir);

  return {
    ...process.env,
    [pathKey]: hasBinDir ? currentPath : [binDir, currentPath].filter(Boolean).join(path.delimiter),
  };
}

export interface BashOptions {
  readonly codeModeWaitMs?: number;
  readonly createForegroundBash?: typeof createBashToolDefinition;
  readonly resolveShellSettings?: (ctx: ExtensionContext) => {
    readonly shellPath?: string;
    readonly commandPrefix?: string;
  };
}

export function registerBash(
  pi: ExtensionAPI,
  context: ToolContext,
  dependencies: BashOptions,
  resetRuntime: () => Promise<void>,
  takeNested: (id: string) => boolean,
) {
  const { getManager, resultDelivery, runChanges } = context;
  const makeForegroundBash = dependencies.createForegroundBash ?? createBashToolDefinition;
  const resolveShellSettings =
    dependencies.resolveShellSettings ??
    ((ctx: ExtensionContext) => {
      const settings = SettingsManager.create(ctx.cwd, undefined, {
        projectTrusted: ctx.isProjectTrusted(),
      });
      return {
        shellPath: settings.getShellPath(),
        commandPrefix: settings.getShellCommandPrefix(),
      };
    });
  pi.registerTool({
    // Registering the built-in name is Pi's supported override mechanism.
    // The model sees one canonical shell tool, not a second execution lane.
    name: "bash",
    label: "bash",
    description: BASH_TOOL_DESCRIPTION,
    promptSnippet: BASH_PROMPT_SNIPPET,
    parameters: Type.Object({
      command: Type.String({
        description: BASH_PARAMETER_DESCRIPTIONS.command,
      }),
      timeout: Type.Optional(
        Type.Number({
          exclusiveMinimum: 0,
          maximum: MAX_RUNTIME_TIMEOUT_SECONDS,
          description: BASH_PARAMETER_DESCRIPTIONS.timeout,
        }),
      ),
      title: Type.Optional(
        Type.String({
          description: BASH_PARAMETER_DESCRIPTIONS.title,
        }),
      ),
      working_dir: Type.Optional(
        Type.String({
          description: BASH_PARAMETER_DESCRIPTIONS.workingDir,
        }),
      ),
      yield_time_ms: Type.Optional(
        Type.Integer({
          description: BASH_PARAMETER_DESCRIPTIONS.yieldTimeMs,
        }),
      ),
    }),
    // Code Mode scripts resolve this schema to structured fields — including
    // on isError, where a text-only tool result would reject instead.
    outputSchema: BASH_OUTPUT_SCHEMA,
    // Quick commands show their useful title and a bounded output preview.
    // Commands that actually yield collapse to one compact terminal row; /ps
    // remains the complete invocation/output viewer for every managed process.
    renderCall(args, theme, context) {
      const command = typeof args?.command === "string" ? args.command : "";
      const explicitTitle = typeof args?.title === "string" ? args.title : undefined;
      // Expanded (Ctrl+O): the full command, wrapping; collapsed: the title.
      const label = command
        ? context.expanded === true
          ? command
          : deriveCommandTitle(command, explicitTitle)
        : "...";
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      text.setText(theme.fg("toolTitle", theme.bold(`$ ${label}`)));
      return text;
    },
    renderResult(result, { isPartial, expanded }, theme, context) {
      const rawText = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      // Status comes from structured details, never from parsing the text:
      // an aborted wait reads as a live running terminal, and content like a
      // "killed" directory name cannot masquerade as a status.
      const details = bashDetails(result.details);
      const status =
        details?.status ?? (context.isError ? "failed" : isPartial ? "starting" : "done");
      const terminalRow = details?.yielded === true;
      const word = status === "timed_out" ? "timed out" : status;
      const icon =
        status === "failed" || status === "timed_out"
          ? theme.fg("error", "x")
          : status === "done"
            ? theme.fg("success", "■")
            : status === "killed"
              ? theme.fg("muted", "■")
              : theme.fg("warning", "■");
      const statusColor =
        status === "failed" || status === "timed_out"
          ? "error"
          : status === "done"
            ? "success"
            : status === "killed"
              ? "muted"
              : "warning";
      let body =
        terminalRow && details
          ? `${icon} ${theme.fg("accent", theme.bold(`terminal ${details.id}`))} ${theme.fg(statusColor, word)}${theme.fg("dim", " · ")}${theme.fg("accent", "/ps")}${theme.fg("dim", " to inspect")}`
          : `${icon} ${theme.fg(statusColor, `bash ${word}`)}${theme.fg("dim", " · ")}${theme.fg("accent", "/ps")}${theme.fg("dim", " for details")}`;
      // Quick foreground completions and initial-wait progress show a small
      // human-facing preview (everything when expanded). Once a command
      // actually yields, its row returns to one compact /ps-owned line.
      if (!terminalRow) {
        const preview = quickOutputPreview(
          rawText,
          expanded ? Number.MAX_SAFE_INTEGER : isPartial ? 4 : 6,
          expanded,
        );
        if (preview.length > 0) {
          body += `\n${preview.map((line) => theme.fg("toolOutput", line)).join("\n")}`;
        }
      }
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      text.setText(body);
      return text;
    },
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      signal?.throwIfAborted();
      const nested = takeNested(toolCallId);
      // Preserve the exact command text. Trimming here can break heredocs and
      // multiline scripts; trim only for validation and the display title.
      const command = params.command;
      if (!command.trim()) throw new Error(TERMINAL_ERRORS.emptyCommand);

      // The shell is discarded at exit, so a command that only mutates shell
      // state cannot affect anything. Left to run it would exit 0 and let the
      // model believe the directory or variable persists into the next call.
      if (isStateOnlyCommand(command)) throw new Error(stateOnlyCommandError());

      if (
        params.timeout !== undefined &&
        (!Number.isFinite(params.timeout) ||
          params.timeout <= 0 ||
          params.timeout > MAX_RUNTIME_TIMEOUT_SECONDS)
      ) {
        throw new Error(TERMINAL_ERRORS.invalidTimeout);
      }

      const cwd = path.resolve(ctx.cwd, params.working_dir ?? ".");
      try {
        if (!fs.statSync(cwd).isDirectory()) {
          throw new Error("not a directory");
        }
      } catch {
        throw new Error(TERMINAL_ERRORS.invalidDirectory(cwd));
      }

      // Preserve Pi's built-in shellPath and shellCommandPrefix settings even
      // though this extension replaces the built-in definition.
      const { shellPath, commandPrefix } = resolveShellSettings(ctx);
      const executionCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;

      // Keep the work-bearing part visible when a model prefixes every call
      // with the same long D=/path assignment or `cd ... &&`.
      const title = deriveCommandTitle(command, params.title);

      const runForegroundFallback = async (reason: unknown, resetManagedRuntime: boolean) => {
        signal?.throwIfAborted();
        if (resetManagedRuntime) await resetRuntime();
        signal?.throwIfAborted();
        const reasonText = reason instanceof Error ? reason.message : String(reason);
        const warning = foregroundFallbackWarning(reasonText);
        if (ctx.hasUI) ctx.ui.notify(warning, "warning");

        const fallback = makeForegroundBash(cwd, {
          shellPath,
          commandPrefix,
        });
        try {
          const result = await fallback.execute(
            toolCallId,
            { command, timeout: params.timeout },
            signal,
            onUpdate,
            ctx,
          );
          return {
            ...result,
            content: [{ type: "text" as const, text: warning }, ...result.content],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${warning}\n\n${message}`);
        }
      };

      let manager: TerminalManagerShape;
      let toolRuntime: TerminalRuntime;
      try {
        const bound = await getManager();
        manager = bound.manager;
        // Use the runtime the manager was built on — never a fresh
        // getRuntime() after an interleaved session_shutdown.
        toolRuntime = bound.runtime;
      } catch (managerError) {
        // Manager resolution precedes start(), so no child can exist yet.
        return await runForegroundFallback(managerError, true);
      }

      signal?.throwIfAborted();
      // A long bare `sleep N` while a background terminal runs is the model
      // re-inventing polling: results are pushed, so the sleep only wastes a
      // turn. Point it at terminal_wait instead. Short sleeps are legitimate
      // work (readiness polls, pacing) and run normally, as does any sleep
      // while nothing runs.
      const sleepSeconds = plainSleepSeconds(command);
      if (sleepSeconds !== undefined && sleepSeconds >= PLAIN_SLEEP_GUARD_MIN_SECONDS) {
        const blocking = manager.view
          .list()
          .filter((snap) => snap.status === "running" && snap.yielded === true);
        if (blocking.length > 0) throw new Error(sleepWhileRunningError(blocking));
      }

      const env = getPiShellEnv();
      for (const key of SESSION_ENV_KEYS) delete env[key];
      env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile) env.PI_SESSION_FILE = sessionFile;
      if (ctx.model) {
        env.PI_PROVIDER = ctx.model.provider;
        env.PI_MODEL = ctx.model.id;
      }
      const thinkingLevel = pi.getThinkingLevel();
      if (thinkingLevel) env.PI_REASONING_LEVEL = thinkingLevel;

      let started: TerminalSnapshot;
      signal?.throwIfAborted();
      try {
        started = await runTool(
          toolRuntime,
          manager.start({
            command,
            executionCommand,
            shellPath,
            title,
            cwd,
            env,
            signal,
            timeoutMs: params.timeout === undefined ? undefined : params.timeout * 1000,
          }),
        );
      } catch (error) {
        if (error instanceof SpawnError && error.fallbackSafe) {
          return await runForegroundFallback(error, false);
        }
        // Concurrency, shutdown, asynchronous spawn failure, non-zero exit,
        // timeout, and abort are never retried.
        throw error;
      }

      let updateTimer: NodeJS.Timeout | undefined;
      let updateDirty = false;
      let lastUpdateAt = 0;
      const emitUpdate = () => {
        if (!onUpdate || !updateDirty) return;
        updateDirty = false;
        lastUpdateAt = Date.now();
        const snap = manager.view.get(started.id);
        if (snap?.status !== "running") return;
        try {
          onUpdate({
            content: [{ type: "text", text: buildBashProgress(snap) }],
            details: { id: snap.id, status: "running", yielded: false },
          });
        } catch {
          // A display update must never affect command execution.
        }
      };
      const scheduleUpdate = () => {
        if (!onUpdate) return;
        updateDirty = true;
        const delay = UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          if (updateTimer) clearTimeout(updateTimer);
          updateTimer = undefined;
          emitUpdate();
          return;
        }
        updateTimer ??= setTimeout(() => {
          updateTimer = undefined;
          emitUpdate();
        }, delay);
      };
      const unsubscribe = manager.view.subscribeTo(started.id, scheduleUpdate);
      if (onUpdate) {
        try {
          onUpdate({ content: [], details: undefined });
        } catch {
          // Same display-only boundary.
        }
      }

      const implicitScriptWait = nested && params.yield_time_ms === undefined;
      const waitMs =
        params.yield_time_ms ??
        (nested ? (dependencies.codeModeWaitMs ?? CODE_MODE_WAIT_MS) : DEFAULT_YIELD_TIME_MS);
      const waitForSettlement = () => manager.waitForSettlement(started.id, waitMs);
      let waited: SettlementWaitResult | undefined;
      try {
        waited = await runTool(toolRuntime, waitForSettlement(), {
          signal,
          interruptMessage: TERMINAL_ERRORS.initialWaitAborted(started.id),
        });
      } catch (error) {
        // The user interrupted the initial wait (Esc): the process keeps
        // running and now counts as a yielded background terminal — return
        // that truth instead of a bare failure row.
        if (!signal?.aborted) throw error;
        const live = manager.view.get(started.id);
        if (live === undefined || live.status === "running") {
          return {
            content: [{ type: "text", text: TERMINAL_ERRORS.initialWaitAborted(started.id) }],
            details: { id: started.id, status: "running", yielded: true },
            structuredContent: bashStructuredContent(
              live ?? manager.view.get(started.id) ?? started,
            ),
            isError: true,
          };
        }
        // It settled in the same instant as the abort. The waiter may already
        // have consumed that settlement, so no follow-up would report it and
        // "continues in the background" would be false: return the final
        // result here. The path below consumes any deferred copy, keeping
        // delivery exactly-once.
        waited = { snapshot: live, settled: true };
      } finally {
        unsubscribe();
        if (updateTimer) clearTimeout(updateTimer);
      }
      const snap = waited.snapshot;

      // A script expecting final output must not treat partial data as a completed command.
      if (implicitScriptWait && snap.status === "running") {
        throw new Error(TERMINAL_ERRORS.scriptWaitExpired(snap.id, waitMs));
      }
      // A quick completion is returned by this tool call. Remove any already
      // deferred result from the tiny start→wait registration race.
      if (waited.settled || snap.status !== "running") {
        resultDelivery.consume([snap.id]);
      }

      const changedFiles = runChanges.changedDuring(snap.id);
      const text = buildBashResult(snap, { changedFiles });
      const details: BashResultDetails = {
        id: snap.id,
        status: snap.status,
        yielded: snap.yielded === true,
      };
      return {
        content: [{ type: "text", text }],
        details,
        structuredContent: bashStructuredContent(snap, changedFiles),
        isError:
          snap.status === "failed" ||
          snap.status === "timed_out" ||
          snap.status === "killed" ||
          undefined,
      };
    },
  });
}
