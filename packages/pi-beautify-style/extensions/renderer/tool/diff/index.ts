import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createWriteToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import {
	renderEditDiffResult,
	renderWriteDiffResult,
	type DisplayConfigInput,
} from "./diff-renderer.ts";
import { DEFAULT_TOOL_DISPLAY_CONFIG } from "../../../config/config.ts";
import { patchRegistry, WRITE_OWNERSHIP_SLOT } from "../../../utils/patch-keys.ts";
import {
	capturePreviousContent,
	executeWriteWithMetadata,
	WriteExecutionMetadataStore,
} from "./write-execution.ts";

function resultText(result: any): string {
	const blocks = Array.isArray(result?.content) ? result.content : [];
	return blocks
		.filter((block: any) => block?.type === "text" && typeof block.text === "string")
		.map((block: any) => block.text)
		.join("\n");
}

function unavailableComponent(reason: string, theme: any) {
	return {
		render(width: number): string[] {
			return [
				truncateToWidth(
					theme.fg("warning", `↳ diff unavailable: ${reason}`),
					Math.max(0, width),
					"",
				),
			];
		},
		invalidate() {},
	};
}

export function renderRichToolResult(
	toolName: string,
	result: any,
	options: any,
	theme: any,
	context: any,
	writeMetadata: WriteExecutionMetadataStore,
	/** Plain snapshot or live getter — getter lets /ccstyle panel changes repaint existing diffs. */
	displayConfig: DisplayConfigInput = DEFAULT_TOOL_DISPLAY_CONFIG,
): any | undefined {
	if (options?.isPartial || options?.isError || context?.isError) return undefined;
	const expanded = options?.expanded === true || context?.expanded === true;
	const filePath = context?.args?.file_path ?? context?.args?.path;
	if (toolName === "edit") {
		return renderEditDiffResult(
			result?.details,
			{
				expanded,
				filePath,
				isHovered: options?.isHovered,
				invalidate: () => context?.invalidate?.(),
			},
			displayConfig,
			theme,
			resultText(result),
		);
	}
	if (toolName !== "write") return undefined;
	const metadata = writeMetadata.get(context?.toolCallId);
	if (!metadata) {
		// 第三方工具可能不是本地文件写入；没有快照时保留原结果。
		if (!ownsWriteTool()) return undefined;
		return unavailableComponent("execution metadata is unavailable", theme);
	}
	if (metadata.diffUnavailableReason) {
		return unavailableComponent(metadata.diffUnavailableReason, theme);
	}
	return renderWriteDiffResult(
		typeof context?.args?.content === "string" ? context.args.content : undefined,
		{
			expanded,
			filePath,
			previousContent: metadata.previousContent,
			fileExistedBeforeWrite: metadata.fileExistedBeforeWrite,
			isHovered: options?.isHovered,
			invalidate: () => context?.invalidate?.(),
		},
		displayConfig,
		theme,
		resultText(result),
	);
}

/** write 被其他扩展占用时的来源，用于提示冲突。 */
export type ExternalWriteOwner = { source: string; path: string };

type WriteOwnershipState = {
	/** write 是否由本插件执行；undefined 表示尚未确认，按拥有处理以保持既有行为。 */
	owned?: boolean;
	/**
	 * 本插件注册 write override 时该扩展的 sourceInfo.path。
	 * 同一扩展实例里重复执行 session_start（resume、fork、new）不重新加载模块，
	 * getAllTools() 里已经有本插件上一轮注册的 write；凭这个路径把自身注册和第三方占用区分开。
	 */
	registeredPath?: string;
};

function writeOwnership(): WriteOwnershipState {
	return patchRegistry.ensure<WriteOwnershipState>(WRITE_OWNERSHIP_SLOT, () => ({}));
}

/** 第三方（如 Oppi）负责执行时，只在 Pi 等待的 tool_call 阶段读取旧内容。 */
export function observeExternalWrites(pi: ExtensionAPI, store: WriteExecutionMetadataStore): void {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "write" || ctx.mode !== "tui" || !ctx.hasUI || ownsWriteTool()) return;
		const { path, content } = event.input;
		store.delete(event.toolCallId);
		if (typeof path !== "string" || !path || typeof content !== "string") return;
		// 与 Pi 内置 write 的路径展开保持一致。
		const local = path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
		const homeRelative = local.startsWith("~/") || (process.platform === "win32" && local.startsWith("~\\"));
		const absolute = homeRelative ? join(homedir(), local.slice(2)) : resolve(ctx.cwd, local);
		const snapshot = await capturePreviousContent(absolute);
		if (!snapshot.diffUnavailableReason) store.set(event.toolCallId, snapshot);
	});
	pi.on("tool_execution_end", (event) => {
		if (event.toolName === "write" && event.isError) store.delete(event.toolCallId);
	});
}

export function ownsWriteTool(): boolean {
	return writeOwnership().owned !== false;
}

/** getAllTools() 里 write 的注册来源；builtin、未注册、或取不到时返回 undefined。 */
function registeredWriteSource(pi: ExtensionAPI): ExternalWriteOwner | undefined {
	try {
		const tools = pi.getAllTools() as any[];
		const write = tools?.find((tool: any) => tool?.name === "write") as any;
		const sourceInfo = write?.sourceInfo;
		const source = sourceInfo?.source;
		if (!write || typeof source !== "string" || source === "builtin") return undefined;
		return { source, path: typeof sourceInfo?.path === "string" ? sourceInfo.path : "" };
	} catch {
		// getAllTools 在扩展运行时绑定前不可用。
		return undefined;
	}
}

/**
 * 已注册的 write 是否属于第三方。
 *
 * 只把路径与本插件上一轮记下的 registeredPath 不同当作冲突：同一扩展实例里
 * 重复执行 session_start 时，工具表里的 write 就是自己上一轮（或本轮加载时）的注册。
 * registeredPath 未知时宁可让位（回归上游行为），也不抢回第三方持有的 write。
 */
function externalWriteOwner(
	registered: ExternalWriteOwner | undefined,
	state: WriteOwnershipState,
): ExternalWriteOwner | undefined {
	if (!registered) return undefined;
	return registered.path === state.registeredPath ? undefined : registered;
}

export function installWriteOverride(
	pi: ExtensionAPI,
	store = new WriteExecutionMetadataStore(),
	/** write 已被其他扩展占用时回调一次，调用方据此提示冲突。 */
	onExternalOwner?: (owner: ExternalWriteOwner) => void,
): WriteExecutionMetadataStore {
	if (typeof (pi as any).registerTool !== "function") return store;
	const state = writeOwnership();
	const external = externalWriteOwner(registeredWriteSource(pi), state);
	if (external) {
		// 让位：第三方执行 write，渲染层只使用事件快照。
		state.owned = false;
		state.registeredPath = undefined;
		onExternalOwner?.(external);
		return store;
	}
	state.owned = true;
	const nativeWrite = createWriteToolDefinition(process.cwd()) as any;
	pi.registerTool({
		...nativeWrite,
		async execute(
			toolCallId: string,
			params: { path: string; content: string },
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: { cwd: string },
		) {
			return executeWriteWithMetadata(store, toolCallId, params, signal, ctx.cwd);
		},
	});
	// registerTool 同步刷新工具表，这里读到的是刚注册的自身来源。
	state.registeredPath = registeredWriteSource(pi)?.path;
	return store;
}

export {
	DEFAULT_TOOL_DISPLAY_CONFIG,
	type ToolDisplayConfig,
	type DiffViewMode,
	type DiffIndicatorMode,
} from "../../../config/config.ts";
export type { DisplayConfigInput } from "./diff-renderer.ts";
export { WriteExecutionMetadataStore } from "./write-execution.ts";
