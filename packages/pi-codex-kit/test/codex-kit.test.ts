import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import codexKitExtension from "../index.ts";
import { loadCompactSettings } from "../src/compact/settings.ts";

function createFakePi() {
  const tools: string[] = [];
  const events: string[] = [];
  const api = {
    registerTool(tool: { name: string }) {
      tools.push(tool.name);
    },
    on(event: string) {
      events.push(event);
    },
  } as unknown as ExtensionAPI;
  return { api, tools, events };
}

test("registers both apply_patch edit tool and compact lifecycle hooks", () => {
  const prevApply = process.env.PI_APPLY_PATCH_DISABLE;
  const prevKitApply = process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH;
  const prevKitCompact = process.env.PI_CODEX_KIT_DISABLE_COMPACT;
  delete process.env.PI_APPLY_PATCH_DISABLE;
  delete process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH;
  delete process.env.PI_CODEX_KIT_DISABLE_COMPACT;
  try {
    const { api, tools, events } = createFakePi();
    codexKitExtension(api);
    assert.deepEqual(tools, ["edit"]);
    assert.ok(events.includes("session_before_compact"));
    assert.ok(events.includes("before_provider_request"));
  } finally {
    if (prevApply !== undefined) process.env.PI_APPLY_PATCH_DISABLE = prevApply;
    if (prevKitApply !== undefined) process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH = prevKitApply;
    if (prevKitCompact !== undefined) process.env.PI_CODEX_KIT_DISABLE_COMPACT = prevKitCompact;
  }
});

test("respects feature disable environment flags independently", () => {
  const prevApply = process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH;
  const prevCompact = process.env.PI_CODEX_KIT_DISABLE_COMPACT;
  try {
    process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH = "1";
    delete process.env.PI_CODEX_KIT_DISABLE_COMPACT;
    const onlyCompact = createFakePi();
    codexKitExtension(onlyCompact.api);
    assert.deepEqual(onlyCompact.tools, []);
    assert.ok(onlyCompact.events.includes("session_before_compact"));

    delete process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH;
    process.env.PI_CODEX_KIT_DISABLE_COMPACT = "1";
    const onlyPatch = createFakePi();
    codexKitExtension(onlyPatch.api);
    assert.deepEqual(onlyPatch.tools, ["edit"]);
    assert.deepEqual(onlyPatch.events, []);
  } finally {
    if (prevApply === undefined) delete process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH;
    else process.env.PI_CODEX_KIT_DISABLE_APPLY_PATCH = prevApply;
    if (prevCompact === undefined) delete process.env.PI_CODEX_KIT_DISABLE_COMPACT;
    else process.env.PI_CODEX_KIT_DISABLE_COMPACT = prevCompact;
  }
});

test("loads explicit compact settings file cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-codex-kit-"));
  try {
    const file = join(dir, "pi-codex-kit.json");
    await writeFile(file, JSON.stringify({ compactionModel: "gpt-6-luna", maxRetries: 1 }), "utf8");
    const state = await loadCompactSettings(file);
    assert.equal(state.kind, "loaded");
    assert.equal(state.settings.compactionModel, "gpt-6-luna");
    assert.equal(state.settings.maxRetries, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
