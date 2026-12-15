import type { TerminalSnapshot } from "../domain.ts";
import type { TerminalManagerShape } from "../manager.ts";
import type { createDeferredResultDelivery } from "../result-delivery.ts";
import type { createRunChangeTracker } from "../run-changes.ts";
import type { TerminalRuntime } from "../runtime.ts";

export interface ToolContext {
  getManager(): Promise<{ runtime: TerminalRuntime; manager: TerminalManagerShape }>;
  resultDelivery: ReturnType<typeof createDeferredResultDelivery<TerminalSnapshot>>;
  runChanges: ReturnType<typeof createRunChangeTracker>;
  clearSchedulerIfDrained(): void;
  changedFilesFor(snaps: readonly TerminalSnapshot[]): Map<string, readonly string[]>;
}
