import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerApplyPatch } from "./src/apply-patch/index.ts";
import { createCompactExtension } from "./src/compact/compact.ts";

export { applyPatch, parseApplyPatch } from "./src/apply-patch/apply-patch.ts";
export { registerApplyPatch } from "./src/apply-patch/index.ts";
export { createCompactExtension } from "./src/compact/compact.ts";

export default function codexKitExtension(pi: ExtensionAPI): void {
  registerApplyPatch(pi);
  if (process.env.PI_CODEX_KIT_DISABLE_COMPACT !== "1") {
    createCompactExtension()(pi);
  }
}
