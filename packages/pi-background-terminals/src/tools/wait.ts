import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { TerminalSnapshot } from "../domain.ts";
import { runTool } from "../runtime.ts";
import type { ToolContext } from "./context.ts";
import { DEFAULT_TERMINAL_WAIT_SECONDS, MAX_TERMINAL_WAIT_SECONDS } from "../constants.ts";
import {
  TERMINAL_WAIT_TOOL_DESCRIPTION,
  TERMINAL_WAIT_PROMPT_SNIPPET,
  TERMINAL_WAIT_PARAMETER_DESCRIPTIONS,
  TERMINAL_WAIT_OUTPUT_FIELD_DESCRIPTIONS,
  TERMINAL_ERRORS,
  buildTerminalWaitResult,
} from "../prompt.ts";
const TERMINAL_WAIT_OUTPUT_SCHEMA = Type.Object({
  settled: Type.Array(
    Type.Object({
      id: Type.String(),
      status: Type.Union([
        Type.Literal("done"),
        Type.Literal("failed"),
        Type.Literal("timed_out"),
        Type.Literal("killed"),
      ]),
      exitCode: Type.Optional(Type.Integer()),
      signal: Type.Optional(Type.String()),
    }),
    { description: TERMINAL_WAIT_OUTPUT_FIELD_DESCRIPTIONS.settled },
  ),
  running: Type.Array(Type.String(), {
    description: TERMINAL_WAIT_OUTPUT_FIELD_DESCRIPTIONS.running,
  }),
  alreadyReported: Type.Array(Type.String(), {
    description: TERMINAL_WAIT_OUTPUT_FIELD_DESCRIPTIONS.alreadyReported,
  }),
  text: Type.String({ description: TERMINAL_WAIT_OUTPUT_FIELD_DESCRIPTIONS.text }),
});
export function registerWait(pi: ExtensionAPI, context: ToolContext) {
  const { getManager, resultDelivery, clearSchedulerIfDrained, changedFilesFor } = context;
  pi.registerTool({
    name: "terminal_wait",
    label: "terminal_wait",
    description: TERMINAL_WAIT_TOOL_DESCRIPTION,
    promptSnippet: TERMINAL_WAIT_PROMPT_SNIPPET,
    parameters: Type.Object({
      ids: Type.Optional(
        Type.Array(Type.String(), {
          description: TERMINAL_WAIT_PARAMETER_DESCRIPTIONS.ids,
        }),
      ),
      timeout: Type.Optional(
        Type.Integer({
          description: TERMINAL_WAIT_PARAMETER_DESCRIPTIONS.timeout,
        }),
      ),
    }),
    // Code Mode scripts resolve this schema to structured fields — including
    // on isError, where a text-only tool result would reject instead.
    outputSchema: TERMINAL_WAIT_OUTPUT_SCHEMA,
    renderCall(args, theme, context) {
      const ids = Array.isArray(args?.ids)
        ? (args.ids as unknown[]).filter((id) => typeof id === "string")
        : [];
      const label = ids.length > 0 ? ids.join(" ") : "all";
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      text.setText(
        `${theme.fg("toolTitle", theme.bold("terminal_wait"))} ${theme.fg("accent", label)}`,
      );
      return text;
    },
    renderResult(result, _options, theme, context) {
      const details = result.details as
        | {
            settled?: Array<{ id: string; status: string; exitCode?: number; signal?: string }>;
            running?: string[];
            alreadyReported?: string[];
          }
        | undefined;
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      if (!details) {
        const message = result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
          .split("\n")[0]
          ?.trim();
        text.setText(`${theme.fg("error", "x")} ${theme.fg("error", message || "wait failed")}`);
        return text;
      }
      const settled = details.settled ?? [];
      const running = details.running ?? [];
      let summary: string;
      if (settled.length > 0) {
        const first = settled[0];
        const word =
          first.status === "timed_out"
            ? "timed out"
            : first.status === "killed"
              ? "killed"
              : (first.signal ?? `exit ${first.exitCode ?? "?"}`);
        summary = `${first.id} ${word}${settled.length > 1 ? ` +${settled.length - 1} more` : ""}`;
      } else if (running.length > 0) {
        summary = `${running.length} still running`;
      } else {
        summary = "nothing pending";
      }
      const icon =
        context.isError || settled.some((s) => s.status === "failed" || s.status === "timed_out")
          ? theme.fg("error", "x")
          : theme.fg("success", "■");
      text.setText(
        `${icon} ${theme.fg("toolTitle", theme.bold("terminal_wait"))} ${theme.fg("muted", "·")} ${theme.fg("accent", summary)}`,
      );
      return text;
    },
    async execute(_toolCallId, params, signal) {
      const { runtime: toolRuntime, manager } = await getManager();
      const timeoutSeconds = Math.max(
        1,
        Math.min(
          MAX_TERMINAL_WAIT_SECONDS,
          Number.isFinite(params.timeout)
            ? Math.floor(params.timeout as number)
            : DEFAULT_TERMINAL_WAIT_SECONDS,
        ),
      );

      const respond = (
        settled: TerminalSnapshot[],
        alreadyReported: TerminalSnapshot[],
        running: TerminalSnapshot[],
      ) => {
        const text = buildTerminalWaitResult({
          settled,
          alreadyReported,
          running,
          timeoutSeconds,
          changedFiles: changedFilesFor(settled),
        });
        // Absent rather than undefined: structuredContent must be strict
        // JSON for code-mode consumers.
        const settledFields = settled.map((snap) => ({
          id: snap.id,
          status: snap.status,
          ...(snap.exitCode !== undefined ? { exitCode: snap.exitCode } : {}),
          ...(snap.signal !== undefined ? { signal: snap.signal } : {}),
        }));
        return {
          content: [{ type: "text" as const, text }],
          details: {
            settled: settledFields,
            running: running.map((snap) => snap.id),
            alreadyReported: alreadyReported.map((snap) => snap.id),
          },
          structuredContent: {
            settled: settledFields,
            running: running.map((snap) => snap.id),
            alreadyReported: alreadyReported.map((snap) => snap.id),
            text,
          },
          isError:
            settled.some((snap) => snap.status === "failed" || snap.status === "timed_out") ||
            undefined,
        };
      };

      const dedupedIds =
        params.ids === undefined
          ? undefined
          : [...new Set(params.ids.filter((id): id is string => typeof id === "string"))];
      // An empty list after filtering means "all running", like omission.
      const explicitIds =
        dedupedIds !== undefined && dedupedIds.length > 0 ? dedupedIds : undefined;

      if (explicitIds === undefined) {
        // Results already queued for delivery are returned by the wait
        // itself rather than also arriving as a follow-up message.
        const pending = resultDelivery.drain();
        clearSchedulerIfDrained();
        if (pending.length > 0) {
          // The default target set is every running background terminal, so
          // a queued result does not mean nothing is left: report what is
          // still running, or the script reads "nothing pending" and stops
          // waiting while a terminal it never asked about keeps going.
          const taken = new Set(pending.map((snap) => snap.id));
          const stillRunning = manager.view
            .list()
            .filter(
              (snap) => snap.status === "running" && snap.yielded === true && !taken.has(snap.id),
            );
          return respond(pending, [], stillRunning);
        }
        const targets = manager.view
          .list()
          .filter((snap) => snap.status === "running" && snap.yielded === true);
        if (targets.length === 0) throw new Error(TERMINAL_ERRORS.waitNothing);
        return await runWait(
          targets.map((snap) => snap.id),
          [],
        );
      }

      const pendingTaken = resultDelivery.take(explicitIds);
      const unknown = explicitIds.find(
        (id) => manager.view.get(id) === undefined && pendingTaken.every((snap) => snap.id !== id),
      );
      if (unknown !== undefined) {
        for (const snap of pendingTaken) resultDelivery.defer(snap);
        throw new Error(
          TERMINAL_ERRORS.unknownTerminal(
            unknown,
            manager.view.list().map((snap) => snap.id),
          ),
        );
      }
      clearSchedulerIfDrained();
      const seen = manager.view.list();
      const targets = explicitIds
        .map((id) => seen.find((snap) => snap.id === id))
        .filter((snap): snap is TerminalSnapshot => snap !== undefined);
      const running = targets.filter((snap) => snap.status === "running");
      // A target returned from the pending queue is "settled", not
      // "already reported" — don't classify it twice.
      const pendingIds = new Set(pendingTaken.map((snap) => snap.id));
      const alreadyReported = targets.filter(
        (snap) => snap.status !== "running" && !pendingIds.has(snap.id),
      );
      if (pendingTaken.length > 0) {
        return respond(pendingTaken, alreadyReported, running);
      }
      if (running.length === 0) {
        return respond([], alreadyReported, []);
      }
      return await runWait(
        running.map((snap) => snap.id),
        alreadyReported,
      );

      async function runWait(runningIds: string[], reported: TerminalSnapshot[]) {
        const snapshots = await runTool(
          toolRuntime,
          manager.waitForAny(runningIds, timeoutSeconds * 1000),
          { signal, interruptMessage: TERMINAL_ERRORS.waitAborted },
        );
        // Multiple calls can observe the same exit. Only one can take its output.
        const settled = snapshots.filter((snap) => snap.status !== "running");
        const claimed = resultDelivery.take(settled.map((snap) => snap.id));
        clearSchedulerIfDrained();
        const ids = new Set(claimed.map((snap) => snap.id));
        return respond(
          claimed,
          [...reported, ...settled.filter((snap) => !ids.has(snap.id))],
          snapshots.filter((snap) => snap.status === "running"),
        );
      }
    },
  });
}
