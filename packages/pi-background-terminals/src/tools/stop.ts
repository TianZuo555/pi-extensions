import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { TerminalSnapshot } from "../domain.ts";
import { runTool } from "../runtime.ts";
import type { ToolContext } from "./context.ts";
import {
  TERMINAL_STOP_TOOL_DESCRIPTION,
  TERMINAL_STOP_PROMPT_SNIPPET,
  TERMINAL_STOP_PARAMETER_DESCRIPTIONS,
  TERMINAL_STOP_TEXT,
  TERMINAL_ERRORS,
  buildTerminalResultMessage,
} from "../prompt.ts";
export function registerStop(pi: ExtensionAPI, context: ToolContext) {
  const { getManager, resultDelivery, clearSchedulerIfDrained, runChanges } = context;
  pi.registerTool({
    name: "terminal_stop",
    label: "terminal_stop",
    description: TERMINAL_STOP_TOOL_DESCRIPTION,
    promptSnippet: TERMINAL_STOP_PROMPT_SNIPPET,
    parameters: Type.Object({
      id: Type.String({
        description: TERMINAL_STOP_PARAMETER_DESCRIPTIONS.id,
      }),
    }),
    renderCall(args, theme, context) {
      const id = typeof args?.id === "string" ? args.id : "...";
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      text.setText(
        `${theme.fg("toolTitle", theme.bold("terminal_stop"))} ${theme.fg("accent", id)}`,
      );
      return text;
    },
    renderResult(result, _options, theme, context) {
      const details = result.details as { id?: string; status?: string } | undefined;
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      if (!details) {
        const message = result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
          .split("\n")[0]
          ?.trim();
        text.setText(`${theme.fg("error", "x")} ${theme.fg("error", message || "stop failed")}`);
        return text;
      }
      text.setText(
        `${theme.fg("muted", "■")} ${theme.fg("toolTitle", theme.bold("terminal_stop"))} ${theme.fg("muted", "·")} ${theme.fg("accent", `${details.id ?? "?"} ${details.status ?? ""}`)}`,
      );
      return text;
    },
    async execute(_toolCallId, params, signal) {
      const { runtime: toolRuntime, manager } = await getManager();
      const existing = manager.view.get(params.id);
      if (!existing) {
        throw new Error(
          TERMINAL_ERRORS.unknownTerminal(
            params.id,
            manager.view.list().map((snap) => snap.id),
          ),
        );
      }
      const done = (snap: TerminalSnapshot, text: string) => ({
        content: [{ type: "text" as const, text }],
        details: { id: snap.id, status: snap.status },
      });
      if (existing.status !== "running") {
        // A result still queued for delivery is returned here; nothing may
        // report it twice.
        const pending = resultDelivery.take([params.id]);
        clearSchedulerIfDrained();
        if (pending.length > 0) {
          return done(
            pending[0],
            buildTerminalResultMessage(
              pending[0],
              Number.POSITIVE_INFINITY,
              runChanges.changedDuring(pending[0].id),
            ),
          );
        }
        return done(existing, TERMINAL_STOP_TEXT.alreadyExited(existing));
      }
      const snap = await runTool(toolRuntime, manager.stop(params.id), {
        signal,
        interruptMessage: TERMINAL_ERRORS.stopInterrupted,
      });
      if (snap.status === "running")
        return done(snap, TERMINAL_STOP_TEXT.stillTerminating(snap.id));
      const [claimed] = resultDelivery.take([params.id]);
      clearSchedulerIfDrained();
      if (!claimed) return done(snap, TERMINAL_STOP_TEXT.alreadyExited(snap));
      return done(
        snap,
        snap.status === "killed"
          ? TERMINAL_STOP_TEXT.stopped(snap)
          : buildTerminalResultMessage(
              claimed,
              Number.POSITIVE_INFINITY,
              runChanges.changedDuring(snap.id),
            ),
      );
    },
  });
}
