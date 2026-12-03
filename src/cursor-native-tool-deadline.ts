import { resolveCursorMcpToolTimeoutMs } from "./cursor-mcp-timeout-override.js";
import { getNumber, getString } from "./cursor-record-utils.js";
import { getToolArgs } from "./cursor-transcript-utils.js";

/** Slack after a tool's own timeout before its silence stops being plausible. */
const CURSOR_NATIVE_TOOL_DEADLINE_GRACE_MS = 30_000;

export const CURSOR_NATIVE_TOOL_MAX_SILENCE_MS_ENV = "PI_CURSOR_NATIVE_TOOL_MAX_SILENCE_MS";
export const CURSOR_NATIVE_TOOL_MAX_SILENCE_SECONDS_ENV = "PI_CURSOR_NATIVE_TOOL_MAX_SILENCE_SECONDS";

/**
 * Used when a tool call declares no timeout of its own. A completion event that
 * never arrives must not disarm the stall watch for long, so the disarm is
 * capped rather than open-ended; any real output from the tool emits progress
 * events and restarts the accounting anyway. Kept short because the native
 * read/grep-style tools that take this path settle in seconds — when the stream
 * wedges after their start event and eats the completion, this cap is the only
 * thing that lets the stall watch fire and recover the run.
 */
const DEFAULT_CURSOR_NATIVE_TOOL_MAX_SILENCE_MS = 60_000;
const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647;

function parsePositiveTimeout(value: string | undefined): number | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
	// Over-range delays overflow setTimeout into a 1ms fire, which would spin the
	// stall watch's native-deadline re-arm loop.
	return Math.min(parsed, MAX_NODE_TIMER_DELAY_MS);
}

/** Silence cap for a native tool call with no declared timeout, in ms. */
export function resolveCursorNativeToolMaxSilenceMs(
	env: Record<string, string | undefined> = process.env,
): number {
	const explicitMs = parsePositiveTimeout(env[CURSOR_NATIVE_TOOL_MAX_SILENCE_MS_ENV]);
	if (explicitMs !== undefined) return explicitMs;
	const explicitSeconds = parsePositiveTimeout(env[CURSOR_NATIVE_TOOL_MAX_SILENCE_SECONDS_ENV]);
	if (explicitSeconds !== undefined) return Math.min(explicitSeconds * 1000, MAX_NODE_TIMER_DELAY_MS);
	return DEFAULT_CURSOR_NATIVE_TOOL_MAX_SILENCE_MS;
}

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
			: resolveCursorNativeToolMaxSilenceMs();
	return nowMs + bound + graceMs;
}
