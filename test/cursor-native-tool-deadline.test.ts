import { describe, expect, it } from "vitest";
import {
	resolveCursorNativeToolDeadlineMs,
	resolveCursorNativeToolMaxSilenceMs,
} from "../src/cursor-native-tool-deadline.js";

describe("resolveCursorNativeToolDeadlineMs", () => {
	const now = 1_000_000;

	it("bounds the disarm by the tool's own declared timeout plus grace", () => {
		// A native `shell` running `sleep 20` declares timeout: 30000, so its silence
		// is expected up to that point; 30s of grace covers scheduling jitter.
		expect(resolveCursorNativeToolDeadlineMs({ name: "shell", args: { command: "sleep 20", timeout: 30_000 } }, now))
			.toBe(now + 30_000 + 30_000);
	});

	it("reads args from the input alias the SDK and Pi both use", () => {
		expect(resolveCursorNativeToolDeadlineMs({ type: "shell", input: { timeout: 5_000 } }, now)).toBe(now + 35_000);
	});

	it("still bounds a call that declares no timeout", () => {
		// An open-ended disarm would let a dead stream park the drain for the rest of
		// the run; the default cap is short because the undeclared native tools
		// (read/grep-style) settle in seconds on a live stream.
		expect(resolveCursorNativeToolDeadlineMs({ name: "shell", args: { command: "make" } }, now)).toBe(now + 90_000);
		expect(resolveCursorNativeToolDeadlineMs({ name: "shell", args: { timeout: 0 } }, now)).toBe(now + 90_000);
		expect(resolveCursorNativeToolDeadlineMs({ name: "shell", args: { timeout: -1 } }, now)).toBe(now + 90_000);
	});

	it("honours the silence-cap env overrides", () => {
		const env = { PI_CURSOR_NATIVE_TOOL_MAX_SILENCE_MS: "5000" };
		expect(resolveCursorNativeToolMaxSilenceMs(env)).toBe(5_000);
		expect(resolveCursorNativeToolMaxSilenceMs({ PI_CURSOR_NATIVE_TOOL_MAX_SILENCE_SECONDS: "7" })).toBe(7_000);
		expect(resolveCursorNativeToolMaxSilenceMs({ PI_CURSOR_NATIVE_TOOL_MAX_SILENCE_MS: "junk" })).toBe(60_000);
		expect(resolveCursorNativeToolMaxSilenceMs({ PI_CURSOR_NATIVE_TOOL_MAX_SILENCE_MS: "0" })).toBe(60_000);
	});

	it("ignores non-numeric timeouts", () => {
		expect(resolveCursorNativeToolDeadlineMs({ name: "shell", args: { timeout: "30000" } }, now)).toBe(now + 90_000);
		expect(resolveCursorNativeToolDeadlineMs("not-a-tool-call", now)).toBe(now + 90_000);
	});

	it("uses the SDK MCP tool timeout as the bound for a Cursor-configured MCP call", () => {
		// An MCP call declares no timeout of its own: the SDK applies
		// resolveCursorMcpToolTimeoutMs (3600s by default) around callTool, so that —
		// not the generic silence cap — is what makes its silence plausible.
		expect(resolveCursorNativeToolDeadlineMs({ name: "mcp", args: { toolName: "slow_tool" } }, now))
			.toBe(now + 3_600_000 + 30_000);
	});
});
