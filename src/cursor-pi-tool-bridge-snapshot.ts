import type {
	CursorPiBridgeToolDefinition,
	CursorPiCodemodeNamespace,
	CursorPiToolBridgeSnapshot,
	CursorPiToolBridgeSnapshotApi,
	CursorPiToolBridgeSnapshotOptions,
} from "./cursor-pi-tool-bridge-types.js";
import { createMcpToolName, normalizeMcpInputSchema, stableNameHash } from "./cursor-pi-tool-bridge-mcp.js";
export {
	CURSOR_PI_TOOL_BRIDGE_ENV,
	resolveCursorPiToolBridgeBuiltinsEnabled,
	resolveCursorPiToolBridgeEnabled,
} from "./cursor-pi-tool-bridge-env.js";
import { isRegisteredCursorNativeToolName } from "./cursor-native-tool-display-state.js";
import { isExcludedFromCursorBridgeExposure } from "./cursor-tool-presentation-registry.js";

const OVERLAPPING_CURSOR_NATIVE_PI_BUILTIN_TOOL_NAMES = new Set(["read", "bash", "write", "edit", "grep", "find", "ls"]);

/** Exposures whose tools Cursor cannot call directly but codemode scripts can reach. */
const CODEMODE_ONLY_TOOL_EXPOSURES = new Set(["codemode", "deferred"]);

const CODEMODE_PI_TOOL_NAME = "codemode";

/**
 * MCP namespace tools (mcp__<server>__<tool>) appear in no model-facing tool list, so Cursor has no
 * way to know they exist unless told; pi's own codemode description deliberately omits deferred tools.
 */
const CURSOR_CODEMODE_NAMESPACE_PROMPT_GUIDELINES = [
	'MCP namespace tools (mcp__<server>__<tool>) appear in no tool list and run only inside codemode scripts; find them with await searchTools("<keyword>") (e.g. "glean"), then call tools.mcp__<server>__<tool>(...).',
];

export function createEmptySnapshot(): CursorPiToolBridgeSnapshot {
	return {
		tools: [],
		codemodeNamespaces: [],
		mcpToolNameToPiToolName: new Map(),
		piToolNameToMcpToolName: new Map(),
	};
}

function collectCodemodeNamespaces(allTools: ReturnType<CursorPiToolBridgeSnapshotApi["getAllTools"]>): CursorPiCodemodeNamespace[] {
	const descriptionByName = new Map<string, string | undefined>();
	for (const tool of allTools) {
		const namespace = tool.namespace;
		if (!namespace || !CODEMODE_ONLY_TOOL_EXPOSURES.has(tool.exposure)) continue;
		if (descriptionByName.has(namespace.name)) continue;
		// Descriptions render inside a single-line manifest bullet; collapse any embedded newlines.
		const description =
			namespace.description?.trim().replace(/\s*\n+\s*/g, " ") || namespace.instructions?.split("\n", 1)[0]?.trim() || undefined;
		descriptionByName.set(namespace.name, description);
	}
	return [...descriptionByName.entries()]
		.map(([name, description]) => (description ? { name, description } : { name }))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function isOverlappingCursorNativePiToolName(toolName: string): boolean {
	return OVERLAPPING_CURSOR_NATIVE_PI_BUILTIN_TOOL_NAMES.has(toolName);
}

export function buildCursorPiToolBridgeSurfaceSignature(snapshot: CursorPiToolBridgeSnapshot): string {
	if (snapshot.tools.length === 0) return "bridge:empty";
	const serializedTools = snapshot.tools
		.map((tool) =>
			JSON.stringify({
				piToolName: tool.piToolName,
				mcpToolName: tool.mcpToolName,
				description: tool.description,
				promptGuidelines: tool.promptGuidelines,
				inputSchema: tool.inputSchema,
				source: tool.sourceInfo?.source,
				path: tool.sourceInfo?.path,
				scope: tool.sourceInfo?.scope,
			}),
		)
		.sort()
		.join("\0");
	return `bridge:on:${stableNameHash(serializedTools)}:${stableNameHash(JSON.stringify(snapshot.codemodeNamespaces))}`;
}

export function buildCursorPiToolBridgeSnapshot(
	pi: CursorPiToolBridgeSnapshotApi,
	options: CursorPiToolBridgeSnapshotOptions = {},
): CursorPiToolBridgeSnapshot {
	const activeToolNames = new Set(pi.getActiveTools());
	const allTools = pi.getAllTools();
	const codemodeNamespaces = collectCodemodeNamespaces(allTools);
	const usedMcpToolNames = new Set<string>();
	const mcpToolNameToPiToolName = new Map<string, string>();
	const piToolNameToMcpToolName = new Map<string, string>();
	const tools: CursorPiBridgeToolDefinition[] = [];

	const exposeOverlappingBuiltins = options.exposeOverlappingBuiltins === true;

	for (const tool of allTools) {
		if (!activeToolNames.has(tool.name)) continue;
		if (isExcludedFromCursorBridgeExposure(tool.name) && isRegisteredCursorNativeToolName(tool.name, pi)) continue;
		if (!exposeOverlappingBuiltins && isOverlappingCursorNativePiToolName(tool.name)) continue;

		const mcpToolName = createMcpToolName(tool.name, usedMcpToolNames);
		const description = tool.description || `Run pi tool ${tool.name}`;
		mcpToolNameToPiToolName.set(mcpToolName, tool.name);
		piToolNameToMcpToolName.set(tool.name, mcpToolName);
		tools.push({
			piToolName: tool.name,
			mcpToolName,
			description,
			promptGuidelines:
				tool.name === CODEMODE_PI_TOOL_NAME && codemodeNamespaces.length > 0
					? [...(tool.promptGuidelines ?? []), ...CURSOR_CODEMODE_NAMESPACE_PROMPT_GUIDELINES]
					: tool.promptGuidelines,
			inputSchema: normalizeMcpInputSchema(tool.parameters),
			sourceInfo: tool.sourceInfo,
		});
	}

	return { tools, codemodeNamespaces, mcpToolNameToPiToolName, piToolNameToMcpToolName };
}
