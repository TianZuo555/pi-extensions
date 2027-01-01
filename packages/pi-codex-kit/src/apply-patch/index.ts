import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { applyPatch } from "./apply-patch.ts";
import {
  APPLY_PATCH_PARAMETER_DESCRIPTION,
  APPLY_PATCH_PROMPT_GUIDELINES,
  APPLY_PATCH_PROMPT_SNIPPET,
  APPLY_PATCH_TOOL_DESCRIPTION,
} from "./prompt.ts";

const parameters = Type.Object({
  patch: Type.String({ description: APPLY_PATCH_PARAMETER_DESCRIPTION }),
});

export function registerApplyPatch(pi: ExtensionAPI): void {
  if (
    process.env.PI_APPLY_PATCH_DISABLE === "1" ||
    process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH === "1"
  ) {
    return;
  }

  pi.registerTool({
    // Registering the built-in name makes the model see one editing tool.
    name: "edit",
    label: "edit (apply_patch)",
    description: APPLY_PATCH_TOOL_DESCRIPTION,
    promptSnippet: APPLY_PATCH_PROMPT_SNIPPET,
    promptGuidelines: APPLY_PATCH_PROMPT_GUIDELINES,
    parameters,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "sequential",
    prepareArguments: (args: unknown) => {
      const patch =
        typeof args === "string"
          ? args
          : args &&
              typeof args === "object" &&
              typeof (args as { patch?: unknown }).patch === "string"
            ? (args as { patch: string }).patch
            : "";
      return { patch } as Static<typeof parameters>;
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!params.patch.trim()) throw new Error("edit: patch must not be empty");
      const result = await applyPatch(params.patch, ctx.cwd, signal);
      return {
        content: [{ type: "text", text: result.summary }],
        details: result.details,
      };
    },
  });
}

export default registerApplyPatch;
