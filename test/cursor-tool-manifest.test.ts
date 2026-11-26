import { describe, expect, it } from "vitest";
import {
	buildCursorToolManifestText,
	CURSOR_TOOL_MANIFEST_ENV,
	resolveCursorToolManifestEnabled,
} from "../src/cursor-tool-manifest.js";

describe("cursor-tool-manifest", () => {
	it("builds manifest with bridge tools and host summary", () => {
		const text = buildCursorToolManifestText({
			piBridgeEnabled: true,
			bridgeSnapshot: {
				tools: [
					{
						piToolName: "cursor_ask_question",
						mcpToolName: "pi__cursor_ask_question",
						description: "ask",
						inputSchema: { type: "object" },
						sourceInfo: { source: "extension", path: "test", scope: "temporary", origin: "top-level" },
					},
				],
				codemodeNamespaces: [],
				mcpToolNameToPiToolName: new Map([["pi__cursor_ask_question", "cursor_ask_question"]]),
				piToolNameToMcpToolName: new Map([["cursor_ask_question", "pi__cursor_ask_question"]]),
			},
		});

		expect(text).toContain("Callable tool surfaces this run:");
		expect(text).toContain("Cursor host/MCP");
		expect(text).toContain("Pi tool toggles affect pi tools/bridge exposure only");
		expect(text).toContain("pi__cursor_ask_question");
		expect(text).toContain("cursor-replay-*");
	});

	it("omits bridge lines when pi bridge guidance is disabled", () => {
		const text = buildCursorToolManifestText({
			includePiBridgeGuidance: false,
			piBridgeEnabled: true,
			bridgeSnapshot: {
				tools: [
					{
						piToolName: "cursor_ask_question",
						mcpToolName: "pi__cursor_ask_question",
						description: "ask",
						inputSchema: { type: "object" },
						sourceInfo: { source: "extension", path: "test", scope: "temporary", origin: "top-level" },
					},
				],
				codemodeNamespaces: [],
				mcpToolNameToPiToolName: new Map(),
				piToolNameToMcpToolName: new Map(),
			},
		});

		expect(text).toContain("Callable tool surfaces this run:");
		expect(text).toContain("Cursor host/MCP");
		expect(text).toContain("configured MCP depends on Cursor settings");
		expect(text).not.toContain("Pi bridge");
		expect(text).not.toContain("pi__cursor_ask_question");
	});

	it("distinguishes disabled bridge from empty exposure", () => {
		const disabled = buildCursorToolManifestText({ piBridgeEnabled: false });
		const empty = buildCursorToolManifestText({ piBridgeEnabled: true, bridgeSnapshot: { tools: [], codemodeNamespaces: [], mcpToolNameToPiToolName: new Map(), piToolNameToMcpToolName: new Map() } });
		expect(disabled).toContain("Pi bridge: disabled");
		expect(disabled).not.toContain("SwitchMode");
		expect(empty).toContain("no pi__* tools exposed");
	});

	it("describes MCP-only without advertising host tools", () => {
		const text = buildCursorToolManifestText({ nativeToolsEnabled: false });
		expect(text).toContain("Cursor native tools (including task/subagents): disabled");
		expect(text).toContain("configured MCP depends on Cursor settings");
		expect(text).not.toContain("read/shell/search/edit/write");
	});

	it("lists codemode-only namespaces with full descriptions when codemode is bridged", () => {
		const text = buildCursorToolManifestText({
			piBridgeEnabled: true,
			bridgeSnapshot: {
				tools: [
					{
						piToolName: "codemode",
						mcpToolName: "pi__codemode",
						description: "run js",
						inputSchema: { type: "object" },
						sourceInfo: { source: "extension", path: "test", scope: "temporary", origin: "top-level" },
					},
				],
				codemodeNamespaces: [
					{ name: "mcp__Toolbox", description: "Booking Toolbox, flat catalog (~230 tools): Grafana, Glean, sctx. Auth error: `bk genai:mcp:auth --action auth --service <id> --yes`." },
					{ name: "mcp__chrome_devtools", description: "Drive the user's running Chrome. Every page tool needs pageId from list_pages." },
					{ name: "mcp__context7" },
				],
				mcpToolNameToPiToolName: new Map([["pi__codemode", "codemode"]]),
				piToolNameToMcpToolName: new Map([["codemode", "pi__codemode"]]),
			},
		});

		expect(text).toContain("Pi codemode-only MCP namespaces");
		expect(text).toContain("tools.mcp__Toolbox__<tool>(...)");
		expect(text).toContain('await searchTools("<keyword>")');
		// Full descriptions, no truncation.
		expect(text).toContain("mcp__Toolbox — Booking Toolbox, flat catalog (~230 tools): Grafana, Glean, sctx. Auth error: `bk genai:mcp:auth --action auth --service <id> --yes`.");
		expect(text).toContain("mcp__chrome_devtools — Drive the user's running Chrome. Every page tool needs pageId from list_pages.");
		expect(text).toContain("; mcp__context7");
	});

	it("omits the namespaces line when codemode is bridged but no namespaces exist", () => {
		const text = buildCursorToolManifestText({
			piBridgeEnabled: true,
			bridgeSnapshot: {
				tools: [
					{
						piToolName: "codemode",
						mcpToolName: "pi__codemode",
						description: "run js",
						inputSchema: { type: "object" },
						sourceInfo: { source: "extension", path: "test", scope: "temporary", origin: "top-level" },
					},
				],
				codemodeNamespaces: [],
				mcpToolNameToPiToolName: new Map([["pi__codemode", "codemode"]]),
				piToolNameToMcpToolName: new Map([["codemode", "pi__codemode"]]),
			},
		});
		expect(text).toContain("pi__codemode");
		expect(text).not.toContain("codemode-only MCP namespaces");
	});

	it("omits codemode-only namespaces when codemode is not bridged or guidance is off", () => {
		const codemodeNamespaces = [{ name: "mcp__Toolbox", description: "Booking Toolbox" }];
		const withoutCodemode = buildCursorToolManifestText({
			piBridgeEnabled: true,
			bridgeSnapshot: {
				tools: [
					{
						piToolName: "web_search",
						mcpToolName: "pi__web_search",
						description: "search",
						inputSchema: { type: "object" },
						sourceInfo: { source: "extension", path: "test", scope: "temporary", origin: "top-level" },
					},
				],
				codemodeNamespaces,
				mcpToolNameToPiToolName: new Map(),
				piToolNameToMcpToolName: new Map(),
			},
		});
		expect(withoutCodemode).not.toContain("codemode-only MCP namespaces");
		expect(withoutCodemode).not.toContain("Booking Toolbox");

		const guidanceOff = buildCursorToolManifestText({
			includePiBridgeGuidance: false,
			piBridgeEnabled: true,
			bridgeSnapshot: {
				tools: [
					{
						piToolName: "codemode",
						mcpToolName: "pi__codemode",
						description: "run js",
						inputSchema: { type: "object" },
						sourceInfo: { source: "extension", path: "test", scope: "temporary", origin: "top-level" },
					},
				],
				codemodeNamespaces,
				mcpToolNameToPiToolName: new Map(),
				piToolNameToMcpToolName: new Map(),
			},
		});
		expect(guidanceOff).not.toContain("codemode-only MCP namespaces");
	});

	it("defaults manifest env to enabled", () => {
		expect(resolveCursorToolManifestEnabled({})).toBe(true);
		expect(resolveCursorToolManifestEnabled({ [CURSOR_TOOL_MANIFEST_ENV]: "0" })).toBe(false);
	});
});
