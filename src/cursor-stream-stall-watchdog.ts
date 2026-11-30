import type { Run } from "@cursor/sdk";
import { markCursorLocalRunTerminalError } from "./cursor-local-run-terminal-error.js";
import type { CursorSdkEventDebugRecorder } from "./cursor-sdk-event-debug.js";

export const CURSOR_STREAM_STALL_TIMEOUT_MS_ENV = "PI_CURSOR_STREAM_STALL_TIMEOUT_MS";
export const CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV = "PI_CURSOR_STREAM_STALL_TIMEOUT_SECONDS";

// agent-core's own stall detector only watches the model HTTP transport
// (default 30s). A run wedged before that request starts (turn scheduling,
// MCP/plugin init, a previous run never releasing the agent) emits zero
// events and never trips it, so run.wait() hangs forever. This watchdog
// bounds the send-to-first-event window at the pi-cursor-sdk layer. An
// agent's first send pays the cold-start cost (MCP/plugin init, settings
// load), so it gets a wider window than sends on an agent that already
// produced a stream event in this process.
const DEFAULT_CURSOR_STREAM_STALL_FIRST_TIMEOUT_MS = 60_000;
const DEFAULT_CURSOR_STREAM_STALL_SUBSEQUENT_TIMEOUT_MS = 30_000;

// Agent ids that produced at least one stream event in this process. Their
// executor is proven warm, so their later sends get the shorter window.
const warmStreamAgents = new Set<string>();

/** Whether the agent already produced a stream event in this process. */
export function hasCursorStreamStallWarmAgent(agentId: string): boolean {
	return warmStreamAgents.has(agentId);
}

/**
 * Drops the warm record when the agent instance is disposed: a later resume of
 * the same agent id pays the cold executor init again, so it must get the
 * first-send window instead of the shorter warm one.
 */
export function clearCursorStreamStallWarmAgent(agentId: string): void {
	warmStreamAgents.delete(agentId);
}

function parseNonNegativeNumber(value: string | undefined): number | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Returns the stall timeout in ms; 0 disables the watchdog. Explicit env overrides win for both windows. */
export function resolveCursorStreamStallTimeoutMs(
	env: Record<string, string | undefined> = process.env,
	subsequent = false,
): number {
	const explicitMs = parseNonNegativeNumber(env[CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]);
	if (explicitMs !== undefined) return explicitMs;
	const explicitSeconds = parseNonNegativeNumber(env[CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV]);
	if (explicitSeconds !== undefined) return explicitSeconds * 1000;
	return subsequent
		? DEFAULT_CURSOR_STREAM_STALL_SUBSEQUENT_TIMEOUT_MS
		: DEFAULT_CURSOR_STREAM_STALL_FIRST_TIMEOUT_MS;
}

/** Timeout for a send on this agent: the shorter window only once the agent streamed in this process. */
export function resolveCursorStreamStallTimeoutMsForAgent(
	agentId: string | undefined,
	env: Record<string, string | undefined> = process.env,
): number {
	return resolveCursorStreamStallTimeoutMs(env, agentId !== undefined && hasCursorStreamStallWarmAgent(agentId));
}

export class CursorStreamStallError extends Error {
	readonly runId?: string;
	readonly timeoutMs: number;
	constructor(timeoutMs: number, runId?: string) {
		super(
			`Cursor SDK run produced no stream events within ${Math.round(timeoutMs / 1000)}s; ` +
				`the run was cancelled as unresponsive. Retry the prompt.`,
		);
		this.name = "CursorStreamStallError";
		this.timeoutMs = timeoutMs;
		this.runId = runId;
	}
}

export interface CursorStreamStallWatchdog {
	/** Permanently disarms: a single stream event proves the run is alive. */
	noteProgress(): void;
	dispose(): void;
	readonly fired: boolean;
}

export interface StartCursorStreamStallWatchdogParams {
	timeoutMs: number;
	/** Agent behind the send; its first stream event marks it warm for later sends. */
	agentId?: string;
	/** Run handle once `agent.send()` has resolved; undefined before that. */
	getRun: () => Run | undefined;
	/** Fired when the timeout hits before a run handle exists (send never returned). */
	onStallBeforeRun: (error: CursorStreamStallError) => void;
	debugRecorder?: CursorSdkEventDebugRecorder;
}

export function startCursorStreamStallWatchdog(
	params: StartCursorStreamStallWatchdogParams,
): CursorStreamStallWatchdog {
	let done = false;
	let fired = false;
	const timer = setTimeout(() => {
		if (done) return;
		done = true;
		fired = true;
		const run = params.getRun();
		const error = new CursorStreamStallError(params.timeoutMs, run?.id);
		try {
			params.debugRecorder?.recordCoordinatorEvent("stream_stall_watchdog", {
				timeoutMs: params.timeoutMs,
				runId: run?.id,
				hadRunHandle: run !== undefined,
			});
		} catch {
			// Debug capture must not change provider execution.
		}
		if (!run) {
			params.onStallBeforeRun(error);
			return;
		}
		if (run.status === "running") {
			// Folding this into the wait result turns the forced cancel into an
			// "error" outcome instead of a user-looking "cancelled" one.
			markCursorLocalRunTerminalError(run, { message: error.message });
			run.cancel().catch(() => {});
		}
	}, params.timeoutMs);
	timer.unref?.();
	return {
		noteProgress() {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (params.agentId) warmStreamAgents.add(params.agentId);
		},
		dispose() {
			if (done) return;
			done = true;
			clearTimeout(timer);
		},
		get fired() {
			return fired;
		},
	};
}
