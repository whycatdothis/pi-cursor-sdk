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

// Node timers are 32-bit; larger delays overflow and fire after ~1ms.
const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647;

function parseNonNegativeNumber(value: string | undefined): number | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed < 0) return undefined;
	return Math.min(parsed, MAX_NODE_TIMER_DELAY_MS);
}

/** Returns the stall timeout in ms; 0 disables the watchdog. Explicit env overrides win for both windows. */
export function resolveCursorStreamStallTimeoutMs(
	env: Record<string, string | undefined> = process.env,
	subsequent = false,
): number {
	const explicitMs = parseNonNegativeNumber(env[CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]);
	if (explicitMs !== undefined) return explicitMs;
	const explicitSeconds = parseNonNegativeNumber(env[CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV]);
	if (explicitSeconds !== undefined) return Math.min(explicitSeconds * 1000, MAX_NODE_TIMER_DELAY_MS);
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

export const CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV = "PI_CURSOR_LIVE_RUN_STALL_TIMEOUT_MS";
export const CURSOR_LIVE_RUN_STALL_TIMEOUT_SECONDS_ENV = "PI_CURSOR_LIVE_RUN_STALL_TIMEOUT_SECONDS";

// The send-path watchdog disarms on the first stream event, so a run that wedges
// mid-turn (tool continuation, backend stall with no model request in flight)
// needs its own bound while the drain waits for progress. It arms only after the
// run's first progress event (the send→first-event window stays with the
// send-path watchdog above) and only while no bridged pi tool call is executing
// (see waitForProgress), so it can stay short; long bridged tools are never
// cancelled by it.
const DEFAULT_CURSOR_LIVE_RUN_STALL_TIMEOUT_MS = 15_000;

/** Timeout for one no-progress drain wait in ms; 0 disables. Explicit env overrides win. */
export function resolveCursorLiveRunStallTimeoutMs(
	env: Record<string, string | undefined> = process.env,
): number {
	const explicitMs = parseNonNegativeNumber(env[CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV]);
	if (explicitMs !== undefined) return explicitMs;
	const explicitSeconds = parseNonNegativeNumber(env[CURSOR_LIVE_RUN_STALL_TIMEOUT_SECONDS_ENV]);
	if (explicitSeconds !== undefined) return Math.min(explicitSeconds * 1000, MAX_NODE_TIMER_DELAY_MS);
	return DEFAULT_CURSOR_LIVE_RUN_STALL_TIMEOUT_MS;
}

export const CURSOR_STALL_MAX_RETRIES_ENV = "PI_CURSOR_STALL_MAX_RETRIES";

// A stall fire means the wedged run was cancelled without producing anything,
// so re-sending is equivalent to the user retrying the prompt manually — except
// automatic. One retry keeps a wedged turn invisible; more only delays the
// error the user needs to see when the backend is genuinely down.
const DEFAULT_CURSOR_STALL_MAX_RETRIES = 1;

/** Automatic resend attempts after a stall-cancelled run; 0 disables. */
export function resolveCursorStallMaxRetries(
	env: Record<string, string | undefined> = process.env,
): number {
	const explicit = parseNonNegativeNumber(env[CURSOR_STALL_MAX_RETRIES_ENV]);
	if (explicit !== undefined) return Math.floor(explicit);
	return DEFAULT_CURSOR_STALL_MAX_RETRIES;
}

export interface CursorStallRetryOptions {
	/** Automatic re-attempts after a retriable stall; each retry reruns body. */
	maxRetries: number;
	/** Whether the thrown error permits another attempt (abort checks included). */
	isRetriable: (error: unknown) => boolean;
	/** Called before each retry; attempt is 1-based. */
	onRetry?: (error: unknown, attempt: number) => void;
}

/**
 * Reruns body after a retriable stall. The stall watchdogs cancel the wedged
 * run before throwing, so every attempt starts a fresh run — the automatic
 * form of the user resending the prompt.
 */
export async function withCursorStallRetry<T>(options: CursorStallRetryOptions, body: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await body();
		} catch (error) {
			if (attempt >= options.maxRetries || !options.isRetriable(error)) throw error;
			options.onRetry?.(error, attempt + 1);
		}
	}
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
