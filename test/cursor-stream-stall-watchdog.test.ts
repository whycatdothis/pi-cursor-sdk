import type { Run } from "@cursor/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCursorLocalRunTerminalError } from "../src/cursor-local-run-terminal-error.js";
import {
	CursorStreamStallError,
	CURSOR_STREAM_STALL_TIMEOUT_MS_ENV,
	CURSOR_STREAM_STALL_TIMEOUT_SECONDS_ENV,
	clearCursorStreamStallWarmAgent,
	hasCursorStreamStallWarmAgent,
	resolveCursorStreamStallTimeoutMs,
	resolveCursorStreamStallTimeoutMsForAgent,
	startCursorStreamStallWatchdog,
} from "../src/cursor-stream-stall-watchdog.js";

function fakeRun(status: Run["status"] = "running") {
	return {
		id: "run-1",
		status,
		cancel: vi.fn(async () => {}),
	} as unknown as Run & { cancel: ReturnType<typeof vi.fn> };
}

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
