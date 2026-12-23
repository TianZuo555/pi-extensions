/**
 * Background terminals — execute no-stdin shell commands that automatically
 * yield into the background when they outlive a bounded initial wait.
 *
 * Tools for the LLM:
 * - bash: overrides Pi's built-in bash, returns final output when the command
 *   finishes promptly, otherwise returns a terminal id and notifies exactly
 *   once when it exits.
 * - terminal_wait: blocks until a background terminal exits and returns its
 *   result instead of a later completion message — the sleep replacement.
 * - terminal_stop: stops a running terminal's process tree with a one-line
 *   result and no completion message.
 * The user still owns inspection and termination via /ps.
 *
 * While ≥1 process runs, a one-line widget above the editor shows
 * "N background terminal(s) running • /ps to view". `/ps` opens a two-stage
 * full-screen overlay (list → read-only detail with Info/stdout/stderr tabs).
 * Quick Bash rows show a bounded command/output preview; only commands that
 * actually yield collapse to compact /ps-owned terminal rows.
 * * This module owns session state, result notifications and tool registration.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { createCompletionBatchScheduler } from "./src/completion-batcher.ts";
import type { TerminalSnapshot } from "./src/domain.ts";
import { TerminalManager, type TerminalManagerShape } from "./src/manager.ts";
import { buildTerminalResultBatchMessage, describeTerminal } from "./src/prompt.ts";
import { createDeferredResultDelivery } from "./src/result-delivery.ts";
import { createRunChangeTracker, resolveToolPath } from "./src/run-changes.ts";
import { createTerminalRuntime, type TerminalRuntime } from "./src/runtime.ts";
import { registerBash, type BashOptions } from "./src/tools/bash.ts";
import { registerWait } from "./src/tools/wait.ts";
import { registerStop } from "./src/tools/stop.ts";
import type { ToolContext } from "./src/tools/context.ts";
const WIDGET_KEY = "background-terminals";
/** Deep-enough copy of a settled snapshot: live output views keep mutating
 * (late flushes) after settle. Same shape onSettled defers. */
function copySettled(snap: TerminalSnapshot): TerminalSnapshot {
  return { ...snap, stdout: { ...snap.stdout }, stderr: { ...snap.stderr } };
}
export interface BackgroundTerminalsDependencies extends BashOptions {
  readonly createRuntime?: typeof createTerminalRuntime;
}

/** Dependency injection is public only so the pre-spawn fallback is testable. */
export function createBackgroundTerminalsExtension(
  dependencies: BackgroundTerminalsDependencies = {},
) {
  const makeRuntime = dependencies.createRuntime ?? createTerminalRuntime;
  return function backgroundTerminals(pi: ExtensionAPI) {
    let runtime: TerminalRuntime | undefined;
    let managerPromise:
      | Promise<{ runtime: TerminalRuntime; manager: TerminalManagerShape }>
      | undefined;
    let sessionContext: ExtensionContext | undefined;
    let ui: ExtensionUIContext | undefined;
    let unsubStatus: (() => void) | undefined;
    const resultDelivery = createDeferredResultDelivery<TerminalSnapshot>();
    /** Paths the model wrote with edit/write while commands ran, so a
     * result can say it may predate them. */
    const runChanges = createRunChangeTracker();
    const changedFilesFor = (snaps: readonly TerminalSnapshot[]) => {
      const map = new Map<string, readonly string[]>();
      for (const snap of snaps) {
        const changed = runChanges.changedDuring(snap.id);
        if (changed.length > 0) map.set(snap.id, changed);
      }
      return map;
    };
    // Code Mode passes parentToolCallId on nested calls.
    const nestedCallIds = new Set<string>();
    /** Consumes the nested marker so a stale id can never mark a later call. */
    const takeNested = (toolCallId: string) => nestedCallIds.delete(toolCallId);

    const getRuntime = () => (runtime ??= makeRuntime());

    /** Resolve the manager service once per runtime and wire the extension
     * hooks. Returns the runtime it was built on so callers keep using THAT
     * instance — a session_shutdown arriving between `await getManager()` and
     * the next `getRuntime()` must not silently create a runtime that nothing
     * will ever dispose. */
    const getManager = () => {
      managerPromise ??= (() => {
        const bound = getRuntime();
        return bound.runPromise(TerminalManager).then((manager) => {
          manager.view.setOnSettled(onSettled);
          unsubStatus?.();
          unsubStatus = manager.view.subscribe(() => updateWidget(manager));
          updateWidget(manager);
          return { runtime: bound, manager };
        });
      })();
      return managerPromise;
    };

    /** One-line widget directly above the editor, only while ≥1 yielded
     * terminal runs. A command still inside its initial wait is foreground
     * work — counting it would flash the widget on every quick bash call.
     * Called on every manager notification (including per-output-chunk), so it
     * only touches setWidget when the running count actually changes —
     * replacing the widget factory hundreds of times a second would churn
     * component creation for no visible difference. */
    let widgetRunning = 0;
    const updateWidget = (manager: TerminalManagerShape) => {
      if (!ui) return;
      try {
        const running = manager.view
          .list()
          .filter((snap) => snap.status === "running" && snap.yielded === true).length;
        if (running === widgetRunning) return;
        widgetRunning = running;
        if (running === 0) {
          ui.setWidget(WIDGET_KEY, undefined);
          return;
        }
        ui.setWidget(WIDGET_KEY, (_tui, theme) => {
          const line =
            theme.fg("warning", "■ ") +
            theme.fg("text", `${running} background terminal${running === 1 ? "" : "s"} running`) +
            theme.fg("dim", " • ") +
            theme.fg("accent", "/ps") +
            theme.fg("dim", " to view");
          return {
            render: (width: number) => [truncateToWidth(line, width, "")],
            invalidate: () => {},
          };
        });
      } catch {
        // UI may be unavailable (print/RPC modes or teardown).
      }
    };

    const resultMessage = (snaps: readonly TerminalSnapshot[]) => {
      const results = snaps.map((snap) => ({
        id: snap.id,
        title: snap.title,
        status: snap.status,
        exitCode: snap.exitCode,
        signal: snap.signal,
      }));
      return {
        customType: "background-terminal-result",
        content: buildTerminalResultBatchMessage(snaps, changedFilesFor(snaps)),
        display: true,
        details:
          results.length === 1
            ? results[0]
            : {
                count: results.length,
                ids: results.map((result) => result.id),
                results,
              },
      };
    };

    const deliverResults = (snaps: readonly TerminalSnapshot[], mode: "steer" | "nextTurn") => {
      if (snaps.length === 0) return true;
      try {
        pi.sendMessage(
          resultMessage(snaps),
          // During an active run (turn_end / agent_before_settle), steer delivers
          // at the next turn boundary — after the current tool batch, never
          // mid-stream — so a working model sees the result right away.
          // While idle, or for an all-killed /ps batch, queue for nextTurn so a
          // background exit (e.g. closing a dev server externally) never wakes an
          // idle model. Each terminal is still delivered exactly once, nearby
          // settlements sharing a message.
          mode === "nextTurn" || snaps.every((snap) => snap.status === "killed")
            ? { deliverAs: "nextTurn" }
            : { deliverAs: "steer", triggerTurn: true },
        );
        return true;
      } catch (error) {
        // Session may be shutting down, but retain every snapshot so any later
        // agent-settled flush can retry instead of silently dropping the batch.
        if (sessionContext?.mode !== "tui") {
          console.error("background-terminals: failed to deliver results", error);
        }
        return false;
      }
    };

    let interrupted = false;
    const deliverPending = (mode: "steer" | "nextTurn") => {
      if (interrupted) return;
      const snaps = resultDelivery.drain();
      if (!deliverResults(snaps, mode)) {
        for (const snap of snaps) resultDelivery.defer(snap);
      }
    };
    // Pi adds a steer to the context only after the current tool batch. A
    // steer sent during the batch hides the result from a terminal_wait in
    // that batch: the queue is empty, but the model has not seen the result.
    // So while a run is active, results stay queued until turn_end.
    let agentRunning = false;
    const flushResults = () => {
      if (!agentRunning) deliverPending("nextTurn");
    };
    const resultBatchScheduler = createCompletionBatchScheduler(flushResults);
    const scheduleResultFlush = () => {
      if (!interrupted && resultDelivery.size() > 0) resultBatchScheduler.schedule();
    };

    const onSettled = (snap: TerminalSnapshot, consumed: boolean) => {
      // Foreground bash returns its own result. Every background completion,
      // including one with active waiters, goes through the same take/drain.
      // An interrupted waiter leaves the result queued for delivery.
      if (consumed && !snap.yielded) return;
      resultDelivery.defer(copySettled(snap));
      scheduleResultFlush();
    };

    pi.on("session_start", (_event, ctx) => {
      sessionContext = ctx;
      if (ctx.hasUI) ui = ctx.ui;
    });

    // Code Mode scripts call tools via ctx.executeTool; those calls fire
    // tool_call with parentToolCallId and get ids like "<parent>/<n>".
    // Returning nothing — detection must never block a call.
    pi.on("tool_call", (event) => {
      if (event.toolName === "bash" && event.parentToolCallId) nestedCallIds.add(event.toolCallId);
    });

    // A completion can describe code that no longer exists: a test that
    // finishes after the model edited the code under test still reports the
    // old result. Record only successful edit/write calls (a blocked or
    // failed one changed nothing) and state the fact in the result. Before
    // the first bash call there is no manager and nothing running to note.
    pi.on("tool_result", async (event, ctx) => {
      if (event.isError) return;
      if (event.toolName !== "edit" && event.toolName !== "write") return;
      const target = event.input?.path;
      if (typeof target !== "string" || !managerPromise) return;
      const bound = await managerPromise.catch(() => undefined);
      if (!bound) return;
      runChanges.record(resolveToolPath(target, ctx.cwd), bound.manager.view.list());
    });

    // A custom wake from another extension must not undo the user's interrupt.
    // Include unread results (including any still inside the idle quiet window)
    // in the first request of the next run.
    pi.on("before_agent_start", (event) => {
      if (interrupted) {
        if (event.messageType !== "user") return;
        interrupted = false;
      }
      if (resultDelivery.size() > 0) {
        resultBatchScheduler.clear();
        return { message: resultMessage(resultDelivery.drain()) };
      }
    });

    pi.on("agent_start", () => {
      agentRunning = true;
      nestedCallIds.clear();
    });

    // A result still inside its quiet window when the model ends its turn
    // would otherwise miss the current run — or be lost when print/json mode
    // exits on settlement. Deliver it now: the steer is queued before
    // settlement, so pi continues this same run with it.
    pi.on("agent_before_settle", (event) => {
      if (event.outcome !== "completed" || resultDelivery.size() === 0) return;
      resultBatchScheduler.clear();
      deliverPending("steer");
    });

    // Pi drains steers right after turn_end handlers, before the next model
    // request. Interrupting a tool can leave the assistant stop reason at toolUse.
    pi.on("turn_end", (event, ctx) => {
      if (ctx.signal?.aborted) return;
      const stop = event.message.role === "assistant" ? event.message.stopReason : undefined;
      if (stop === "aborted" || stop === "error" || resultDelivery.size() === 0) return;
      resultBatchScheduler.clear();
      deliverPending("steer");
    });

    // Deliver results held during the run, and retry a failed batch.
    pi.on("agent_settled", (event) => {
      agentRunning = false;
      if (event.aborted) {
        interrupted = true;
        resultBatchScheduler.clear();
        return;
      }
      scheduleResultFlush();
    });

    // /new, /resume, /fork, /reload, and quit all emit session_shutdown for
    // the old extension instance. Processes never survive a session
    // transition: disposing the runtime runs the manager finalizer →
    // disposeAll → every entry scope → SIGTERM→SIGKILL tree kill, each close
    // bounded so a wedged process cannot hang shutdown.
    pi.on("session_shutdown", async () => {
      sessionContext = undefined;
      agentRunning = false;
      interrupted = false;
      nestedCallIds.clear();
      runChanges.clear();
      resultBatchScheduler.clear();
      resultDelivery.clear();
      unsubStatus?.();
      unsubStatus = undefined;
      try {
        ui?.setWidget(WIDGET_KEY, undefined);
      } catch {
        // UI may already be gone.
      }
      widgetRunning = 0;
      ui = undefined;
      const closing = runtime;
      runtime = undefined;
      managerPromise = undefined;
      await closing?.dispose();
    });

    const context: ToolContext = {
      getManager,
      resultDelivery,
      runChanges,
      changedFilesFor,
      clearSchedulerIfDrained() {
        if (resultDelivery.size() === 0) resultBatchScheduler.clear();
      },
    };
    const resetRuntime = async () => {
      const brokenRuntime = runtime;
      runtime = undefined;
      managerPromise = undefined;
      await brokenRuntime?.dispose().catch(() => {});
    };
    registerBash(pi, context, dependencies, resetRuntime, takeNested);
    registerWait(pi, context);
    registerStop(pi, context);

    // --- Result message rendering ------------------------------------------

    pi.registerMessageRenderer("background-terminal-result", (message, _options, theme) => {
      interface ResultDetails {
        readonly id?: string;
        readonly status?: string;
        readonly exitCode?: number;
        readonly signal?: string;
      }
      const details = (message.details ?? {}) as ResultDetails & {
        readonly results?: readonly ResultDetails[];
      };
      const results = details.results?.length ? details.results : [details];
      const failedCount = results.filter((result) => result.status === "failed").length;
      const timedOutCount = results.filter((result) => result.status === "timed_out").length;
      const killedCount = results.filter((result) => result.status === "killed").length;
      const icon =
        failedCount > 0 || timedOutCount > 0
          ? theme.fg("error", "x")
          : killedCount === results.length
            ? theme.fg("muted", "■")
            : theme.fg("success", "■");

      let label: string;
      let how: string;
      if (results.length > 1) {
        label = `${results.length} terminals`;
        const outcomes = [
          failedCount > 0 ? `${failedCount} failed` : undefined,
          timedOutCount > 0 ? `${timedOutCount} timed out` : undefined,
          killedCount > 0 ? `${killedCount} killed` : undefined,
        ].filter(Boolean);
        how = outcomes.length > 0 ? outcomes.join(", ") : "completed";
      } else {
        const result = results[0];
        label = `terminal ${result.id ?? "?"}`;
        how =
          result.status === "killed"
            ? "killed"
            : result.status === "timed_out"
              ? "timed out"
              : (result.signal ?? `exit ${result.exitCode ?? "?"}`);
      }
      const header =
        `${icon} ` +
        theme.fg("accent", theme.bold(label)) +
        theme.fg("muted", ` · ${how} · `) +
        theme.fg("accent", "/ps") +
        theme.fg("dim", " to inspect");

      // The message still carries bounded stdout/stderr for the model, but its
      // TUI renderer is always one line, including in expanded transcript mode.
      return new Text(header, 0, 0);
    });

    // --- Command ------------------------------------------------------------

    pi.registerCommand("ps", {
      description: "List and inspect background terminals",
      handler: async (_args, ctx) => {
        const { manager } = await getManager();
        if (ctx.mode !== "tui") {
          if (ctx.hasUI) {
            const terminals = manager.view.list();
            ctx.ui.notify(
              terminals.length === 0
                ? "No background terminals."
                : terminals.map((snap) => describeTerminal(snap)).join("\n"),
              "info",
            );
          }
          return;
        }
        if (manager.view.size() === 0) {
          ctx.ui.notify("No terminals yet — every bash call in this session appears here.", "info");
          return;
        }
        const { openTerminalPicker } = await import("./src/ui/ps.ts");
        await openTerminalPicker(ctx, manager.view);
      },
    });
  };
}

export default createBackgroundTerminalsExtension();
