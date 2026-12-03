import { resolveCursorMcpToolTimeoutMs } from "./cursor-mcp-timeout-override.js";
import { getNumber, getString } from "./cursor-record-utils.js";
import { getToolArgs } from "./cursor-transcript-utils.js";

/** Slack after a tool's own timeout before its silence stops being plausible. */
const CURSOR_NATIVE_TOOL_DEADLINE_GRACE_MS = 30_000;

/**
 * Used when a tool call declares no timeout of its own. A completion event that
 * never arrives must not disarm the stall watch for the rest of the run, so the
 * disarm is capped rather than open-ended; any real output from the tool emits
 * progress events and restarts the accounting anyway.
 */
const CURSOR_NATIVE_TOOL_MAX_SILENCE_MS = 10 * 60_000;

function isCursorMcpToolCall(toolCall: unknown): boolean {
	const record = toolCall && typeof toolCall === "object" ? (toolCall as Record<string, unknown>) : undefined;
	const name = getString(record, "name") ?? getString(record, "type");
	return name === "mcp";
}

/**
 * Absolute time by which a Cursor-side tool call (native shell, Cursor-configured
 * MCP, …) must have completed, after which its silence is treated as a stall
 * again. Derived from the bound the call declares, so a `sleep 20` shell with
 * `timeout: 30000` cannot be mistaken for a wedge, while a call whose completion
 * never arrives still ends up bounded.
 *
 * MCP calls declare their timeout out of band: the SDK applies
 * `resolveCursorMcpToolTimeoutMs()` (3600s by default), so that is their bound
 * rather than the generic silence cap.
 */
export function resolveCursorNativeToolDeadlineMs(
	toolCall: unknown,
	nowMs: number,
	graceMs = CURSOR_NATIVE_TOOL_DEADLINE_GRACE_MS,
): number {
	const declared = getNumber(getToolArgs(toolCall), "timeout");
	const bound = declared !== undefined && declared > 0
		? declared
		: isCursorMcpToolCall(toolCall)
			? resolveCursorMcpToolTimeoutMs()
			: CURSOR_NATIVE_TOOL_MAX_SILENCE_MS;
	return nowMs + bound + graceMs;
}
