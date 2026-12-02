import type { Run } from "@cursor/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCursorLocalRunTerminalError } from "../src/cursor-local-run-terminal-error.js";
import {
	CursorStreamStallError,
	CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV,
	CURSOR_LIVE_RUN_STALL_TIMEOUT_SECONDS_ENV,
	CURSOR_STALL_MAX_RETRIES_ENV,
	CURSOR_STREAM_STALL_TIMEOUT_MS_ENV,
	CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV,
	clearCursorStreamStallWarmAgent,
	hasCursorStreamStallWarmAgent,
	resolveCursorLiveRunStallTimeoutMs,
	resolveCursorStallMaxRetries,
	resolveCursorStreamStallTimeoutMs,
	resolveCursorStreamStallTimeoutMsForAgent,
	startCursorStreamStallWatchdog,
	withCursorStallRetry,
} from "../src/cursor-stream-stall-watchdog.js";

function fakeRun(status: Run["status"] = "running") {
	return {
		id: "run-1",
		status,
		cancel: vi.fn(async () => {}),
	} as unknown as Run & { cancel: ReturnType<typeof vi.fn> };
}

describe("resolveCursorLiveRunStallTimeoutMs", () => {
	it("defaults to 15s and honors ms/seconds overrides and 0-disable", () => {
		expect(resolveCursorLiveRunStallTimeoutMs({})).toBe(15_000);
		expect(resolveCursorLiveRunStallTimeoutMs({ [CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV]: "45000" })).toBe(45_000);
		expect(resolveCursorLiveRunStallTimeoutMs({ [CURSOR_LIVE_RUN_STALL_TIMEOUT_SECONDS_ENV]: "30" })).toBe(30_000);
		expect(resolveCursorLiveRunStallTimeoutMs({ [CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV]: "0" })).toBe(0);
		// ms wins over seconds; garbage falls back to default
		expect(
			resolveCursorLiveRunStallTimeoutMs({
				[CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV]: "5000",
				[CURSOR_LIVE_RUN_STALL_TIMEOUT_SECONDS_ENV]: "30",
			}),
		).toBe(5000);
		expect(resolveCursorLiveRunStallTimeoutMs({ [CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV]: "nope" })).toBe(15_000);
		expect(resolveCursorLiveRunStallTimeoutMs({ [CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV]: "-5" })).toBe(15_000);
	});

	it("clamps values beyond the 32-bit timer range instead of firing immediately", () => {
		expect(resolveCursorLiveRunStallTimeoutMs({ [CURSOR_LIVE_RUN_STALL_TIMEOUT_MS_ENV]: "99999999999999999999" })).toBe(
			2_147_483_647,
		);
		expect(resolveCursorLiveRunStallTimeoutMs({ [CURSOR_LIVE_RUN_STALL_TIMEOUT_SECONDS_ENV]: "9999999" })).toBe(
			2_147_483_647,
		);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "99999999999999999999" })).toBe(
			2_147_483_647,
		);
	});
});

describe("resolveCursorStreamStallTimeoutMs", () => {
	it("defaults to 60s first / 30s subsequent and honors ms/seconds overrides and 0-disable", () => {
		expect(resolveCursorStreamStallTimeoutMs({})).toBe(60_000);
		expect(resolveCursorStreamStallTimeoutMs({}, true)).toBe(30_000);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "45000" })).toBe(45_000);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV]: "30" })).toBe(30_000);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "0" })).toBe(0);
		// Explicit overrides win over both windows.
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "45000" }, true)).toBe(45_000);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV]: "90" }, true)).toBe(90_000);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "0" }, true)).toBe(0);
		// ms wins over seconds; garbage falls back to default
		expect(
			resolveCursorStreamStallTimeoutMs({
				[CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "5000",
				[CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV]: "30",
			}),
		).toBe(5000);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "nope" })).toBe(60_000);
		expect(resolveCursorStreamStallTimeoutMs({ [CURSOR_STREAM_STALL_TIMEOUT_MS_ENV]: "-5" }, true)).toBe(30_000);
	});
});

describe("startCursorStreamStallWatchdog", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("fires before a run handle exists and rejects through onStallBeforeRun", () => {
		vi.useFakeTimers();
		const onStallBeforeRun = vi.fn();
		startCursorStreamStallWatchdog({ timeoutMs: 1000, getRun: () => undefined, onStallBeforeRun });
		vi.advanceTimersByTime(999);
		expect(onStallBeforeRun).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onStallBeforeRun).toHaveBeenCalledTimes(1);
		const error = onStallBeforeRun.mock.calls[0]![0];
		expect(error).toBeInstanceOf(CursorStreamStallError);
		expect(error.message).toContain("1s"); // 1000ms -> "1s"
		expect(error.message).not.toMatch(/stalled|timeout/i);
	});

	it("cancels a still-running run and folds its cancelled wait result into an error", () => {
		vi.useFakeTimers();
		const run = fakeRun("running");
		const watchdog = startCursorStreamStallWatchdog({
			timeoutMs: 1000,
			getRun: () => run,
			onStallBeforeRun: vi.fn(),
		});
		vi.advanceTimersByTime(1000);
		expect(watchdog.fired).toBe(true);
		expect(run.cancel).toHaveBeenCalledTimes(1);
		// The forced cancel resolves wait() as "cancelled"; the marked terminal
		// error must restore an "error" outcome so it is not read as a user abort.
		const resolved = resolveCursorLocalRunTerminalError(run, { id: run.id, status: "cancelled" }, false);
		expect(resolved.status).toBe("error");
		expect(resolved.error?.message).toContain("no stream events");
		// A genuine user abort (callerAborted) keeps the cancelled outcome.
		const userAbort = resolveCursorLocalRunTerminalError(run, { id: run.id, status: "cancelled" }, true);
		expect(userAbort.status).toBe("cancelled");
	});

	it("does not cancel a run that already left the running state", () => {
		vi.useFakeTimers();
		const run = fakeRun("finished");
		startCursorStreamStallWatchdog({ timeoutMs: 1000, getRun: () => run, onStallBeforeRun: vi.fn() });
		vi.advanceTimersByTime(1000);
		expect(run.cancel).not.toHaveBeenCalled();
		// Nothing was marked, so a finished wait result passes through unchanged.
		const resolved = resolveCursorLocalRunTerminalError(run, { id: run.id, status: "finished" }, false);
		expect(resolved.status).toBe("finished");
	});

	it("stays silent after noteProgress or dispose", () => {
		vi.useFakeTimers();
		const run = fakeRun("running");
		const progressed = startCursorStreamStallWatchdog({
			timeoutMs: 1000,
			getRun: () => run,
			onStallBeforeRun: vi.fn(),
		});
		progressed.noteProgress();
		vi.advanceTimersByTime(60_000);
		expect(run.cancel).not.toHaveBeenCalled();

		const disposed = startCursorStreamStallWatchdog({
			timeoutMs: 1000,
			getRun: () => run,
			onStallBeforeRun: vi.fn(),
		});
		disposed.dispose();
		vi.advanceTimersByTime(60_000);
		expect(run.cancel).not.toHaveBeenCalled();
		expect(disposed.fired).toBe(false);
	});

	it("marks the agent warm only on stream progress, not on fire or dispose", () => {
		vi.useFakeTimers();
		const run = fakeRun("running");
		const progressed = startCursorStreamStallWatchdog({
			timeoutMs: 1000,
			agentId: "agent-progressed",
			getRun: () => run,
			onStallBeforeRun: vi.fn(),
		});
		expect(hasCursorStreamStallWarmAgent("agent-progressed")).toBe(false);
		progressed.noteProgress();
		expect(hasCursorStreamStallWarmAgent("agent-progressed")).toBe(true);
		// Warmth is per-agent: another agent still resolves the first-send window.
		expect(hasCursorStreamStallWarmAgent("agent-other")).toBe(false);
		expect(resolveCursorStreamStallTimeoutMsForAgent("agent-progressed", {})).toBe(30_000);
		expect(resolveCursorStreamStallTimeoutMsForAgent("agent-other", {})).toBe(60_000);
		expect(resolveCursorStreamStallTimeoutMsForAgent(undefined, {})).toBe(60_000);
		// An explicit env override still wins for a warm agent.
		expect(resolveCursorStreamStallTimeoutMsForAgent("agent-progressed", { [CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV]: "90" })).toBe(90_000);

		const fired = startCursorStreamStallWatchdog({
			timeoutMs: 1000,
			agentId: "agent-fired",
			getRun: () => run,
			onStallBeforeRun: vi.fn(),
		});
		vi.advanceTimersByTime(1000);
		expect(fired.fired).toBe(true);
		expect(hasCursorStreamStallWarmAgent("agent-fired")).toBe(false);

		const disposed = startCursorStreamStallWatchdog({
			timeoutMs: 1000,
			agentId: "agent-disposed",
			getRun: () => run,
			onStallBeforeRun: vi.fn(),
		});
		disposed.dispose();
		expect(hasCursorStreamStallWarmAgent("agent-disposed")).toBe(false);
	});

	it("clears the warm record so a disposed agent gets the first-send window again", () => {
		vi.useFakeTimers();
		const watchdog = startCursorStreamStallWatchdog({
			timeoutMs: 1000,
			agentId: "agent-cleared",
			getRun: () => fakeRun("running"),
			onStallBeforeRun: vi.fn(),
		});
		watchdog.noteProgress();
		expect(resolveCursorStreamStallTimeoutMsForAgent("agent-cleared", {})).toBe(30_000);
		clearCursorStreamStallWarmAgent("agent-cleared");
		expect(hasCursorStreamStallWarmAgent("agent-cleared")).toBe(false);
		expect(resolveCursorStreamStallTimeoutMsForAgent("agent-cleared", {})).toBe(60_000);
		// Clearing an unknown id is a no-op.
		clearCursorStreamStallWarmAgent("agent-never-warm");
	});
});

describe("resolveCursorStallMaxRetries", () => {
	it("defaults to 1, honors explicit overrides, and floors fractions", () => {
		expect(resolveCursorStallMaxRetries({})).toBe(1);
		expect(resolveCursorStallMaxRetries({ [CURSOR_STALL_MAX_RETRIES_ENV]: "3" })).toBe(3);
		expect(resolveCursorStallMaxRetries({ [CURSOR_STALL_MAX_RETRIES_ENV]: "0" })).toBe(0);
		expect(resolveCursorStallMaxRetries({ [CURSOR_STALL_MAX_RETRIES_ENV]: "2.9" })).toBe(2);
		// Garbage and negatives fall back to the default.
		expect(resolveCursorStallMaxRetries({ [CURSOR_STALL_MAX_RETRIES_ENV]: "nope" })).toBe(1);
		expect(resolveCursorStallMaxRetries({ [CURSOR_STALL_MAX_RETRIES_ENV]: "-1" })).toBe(1);
	});
});

describe("withCursorStallRetry", () => {
	it("returns the first success without retrying", async () => {
		const body = vi.fn(async () => "ok");
		const onRetry = vi.fn();
		await expect(withCursorStallRetry({ maxRetries: 1, isRetriable: () => true, onRetry }, body)).resolves.toBe("ok");
		expect(body).toHaveBeenCalledOnce();
		expect(onRetry).not.toHaveBeenCalled();
	});

	it("retries a retriable failure and returns the later success", async () => {
		const stall = new Error("wedged");
		let calls = 0;
		const onRetry = vi.fn();
		const result = await withCursorStallRetry({ maxRetries: 1, isRetriable: () => true, onRetry }, async () => {
			calls += 1;
			if (calls === 1) throw stall;
			return "recovered";
		});
		expect(result).toBe("recovered");
		expect(calls).toBe(2);
		expect(onRetry).toHaveBeenCalledWith(stall, 1);
	});

	it("stops after maxRetries and throws the last error", async () => {
		const errors = [new Error("first"), new Error("second")];
		let calls = 0;
		const onRetry = vi.fn();
		await expect(
			withCursorStallRetry({ maxRetries: 1, isRetriable: () => true, onRetry }, async () => {
				const error = errors[calls];
				calls += 1;
				throw error;
			}),
		).rejects.toBe(errors[1]);
		expect(calls).toBe(2);
		expect(onRetry).toHaveBeenCalledOnce();
	});

	it("does not retry an error isRetriable rejects", async () => {
		const body = vi.fn(async () => {
			throw new Error("fatal");
		});
		const onRetry = vi.fn();
		await expect(withCursorStallRetry({ maxRetries: 3, isRetriable: () => false, onRetry }, body)).rejects.toThrow("fatal");
		expect(body).toHaveBeenCalledOnce();
		expect(onRetry).not.toHaveBeenCalled();
	});

	it("treats maxRetries 0 as no automatic retry", async () => {
		const body = vi.fn(async () => {
			throw new Error("wedged");
		});
		await expect(withCursorStallRetry({ maxRetries: 0, isRetriable: () => true }, body)).rejects.toThrow("wedged");
		expect(body).toHaveBeenCalledOnce();
	});
});
