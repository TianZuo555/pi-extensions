import * as fs from "node:fs";
import { BASH_STRUCTURED_OUTPUT_MAX_BYTES } from "./constants.ts";
import type { OutputView, TerminalSnapshot } from "./domain.ts";
import { readLogHeadTail } from "./log-read.ts";
import { codePointStart, completeCodePointEnd } from "./utf8.ts";

// Leave room for the omission marker, including the decimal byte count.
// A tiny remaining budget may fit only a log pointer outside the output field.
const MARKER_BYTES = 48;

function retainedText(view: OutputView, budget: number) {
  if (!view.truncatedBytes && view.totalBytes <= budget) return view.text;
  if (budget < MARKER_BYTES) return "";
  const head = Buffer.from(view.truncatedBytes ? view.head : view.text);
  const tail = view.truncatedBytes ? Buffer.from(view.tail) : head;
  const available = budget - MARKER_BYTES;
  const first = completeCodePointEnd(head.subarray(0, Math.floor(available / 2)));
  const last = tail.subarray(Math.max(0, tail.length - (available - first)));
  const suffix = last.subarray(codePointStart(last));
  const omitted = view.totalBytes - first - suffix.length;
  return `${head.toString("utf8", 0, first)}\n\n[... ${omitted} bytes omitted ...]\n\n${suffix.toString("utf8")}`;
}

function structuredStream(view: OutputView, budget: number) {
  const { spillPath, totalBytes } = view;
  if (!totalBytes) return { text: "", truncated: false, fullPath: undefined };
  const result = (text: string, truncated: boolean) => ({
    text,
    truncated,
    fullPath: truncated && spillPath && fs.existsSync(spillPath) ? spillPath : undefined,
  });
  if (
    view.archiveComplete &&
    spillPath &&
    view.truncatedBytes &&
    (totalBytes <= budget || budget >= MARKER_BYTES + 8)
  ) {
    try {
      const limit = totalBytes <= budget ? budget : budget - MARKER_BYTES;
      const read = readLogHeadTail(spillPath, limit);
      if (read.bytesRead <= budget) return result(read.text, read.omittedStart !== undefined);
    } catch {
      // Retention may have removed the archive since this snapshot was made.
    }
  }
  return result(retainedText(view, budget), view.truncatedBytes > 0 || totalBytes > budget);
}

/** Strict-JSON structured bash result for Code Mode scripts: optional keys
 * are absent rather than undefined. `exit_code` is reported only for a
 * natural exit (status done/failed) — never for running/timed_out/killed,
 * where a forced kill reports platform-specific codes (taskkill exit 1 on
 * Windows) — so the field means the same thing on every platform. */
export function bashStructuredContent(
  snap: TerminalSnapshot,
  changedFiles: readonly string[] = [],
) {
  const stdout = structuredStream(snap.stdout, BASH_STRUCTURED_OUTPUT_MAX_BYTES);
  const separator = stdout.text && !stdout.text.endsWith("\n") ? "\n" : "";
  const remaining =
    BASH_STRUCTURED_OUTPUT_MAX_BYTES - Buffer.byteLength(stdout.text) - separator.length;
  const stderr = structuredStream(snap.stderr, Math.max(0, remaining));
  let output = stdout.text;
  if (stderr.text.length > 0) {
    output += separator + stderr.text;
  }
  return {
    output,
    ...(changedFiles.length ? { changed_files: [...changedFiles] } : {}),
    truncated: stdout.truncated || stderr.truncated,
    ...(stdout.fullPath !== undefined ? { full_output_path: stdout.fullPath } : {}),
    ...(stderr.fullPath !== undefined ? { full_stderr_path: stderr.fullPath } : {}),
    ...((snap.status === "done" || snap.status === "failed") && snap.exitCode !== undefined
      ? { exit_code: snap.exitCode }
      : {}),
    wall_time_seconds: Math.round(((snap.settledAt ?? Date.now()) - snap.createdAt) / 100) / 10,
    terminal_id: snap.id,
    status: snap.status,
  };
}
