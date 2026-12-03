import { scheduler } from "node:timers/promises";
import type { InteractionUpdate, SDKAgent } from "@cursor/sdk";
import { createAssistantMessageEventStream, type ToolResultMessage } from "@earendil-works/pi-ai";
import { makeAssistantMessage, makeContext, makeModel } from "./helpers/pi-harness.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Type } from "typebox";
import { createBridgePiHarness, createTestToolInfo, getCursorPiBridgeMcpUrl } from "./helpers/pi-harness.js";
import { __testUtils as bridgeTestUtils, type CursorPiBridgeToolRequest } from "../src/cursor-pi-tool-bridge.js";
import {
	createCursorLiveRunCoordinator,
	CursorLiveRunAbortError,
	CursorLiveRunStallError,
	hasTrailingUserMessagesAfterToolResults,
	type CursorLiveRun,
} from "../src/cursor-live-run-coordinator.js";
import { CursorSdkTurnCoordinator } from "../src/cursor-provider-turn-coordinator.js";
import type { CursorPiToolBridgeRun } from "../src/cursor-pi-tool-bridge.js";
import {
	cursorLiveRuns,
	drainCursorLiveRunTurn,
	drainExistingCursorLiveRunBeforeSend,
	resetCursorNativeReplayIdleDisposeMs,
	setCursorNativeReplayIdleDisposeMs,
} from "../src/cursor-provider-live-run-drain.js";
import { __testUtils as cursorSdkProcessGuardTestUtils } from "../src/cursor-sdk-process-error-guard.js";

const emitProcessEvent = (event: string | symbol, ...args: unknown[]): boolean =>
	(process.emit as (event: string | symbol, ...args: unknown[]) => boolean).call(process, event, ...args);

function makeAgent(agentId = "agent-1"): SDKAgent {
	return { agentId } as SDKAgent;
}

function makeCursorSdkAbortConnectError(): Error & { rawMessage: string; code: number; cause: DOMException } {
	const error = new Error("[canceled] This operation was aborted") as Error & {
		rawMessage: string;
		code: number;
		cause: DOMException;
	};
	error.name = "ConnectError";
	error.rawMessage = "This operation was aborted";
	error.code = 1;
	error.cause = new DOMException("This operation was aborted", "AbortError");
	// Synthetic canceled input; vendored frames are from the retained SDK 1.0.35 offline capture.
	error.stack =
		"ConnectError: [canceled] This operation was aborted\n" +
		"    at i (file:///repo/node_modules/@cursor/sdk/dist/esm/769.js:1:809)\n" +
		"    at AbortSignal.l (file:///repo/node_modules/@cursor/sdk/dist/esm/769.js:1:13744)\n" +
		"Caused by: AbortError";
	return error;
}

function makeBridgeRun(id: string, pendingPiToolCallIds: string[] = []): CursorPiToolBridgeRun {
	const pending = new Set(pendingPiToolCallIds);
	const pendingListeners = new Set<() => void>();
	const notifyPendingChanged = (): void => {
		for (const listener of [...pendingListeners]) listener();
	};
	return {
		id,
		enabled: true,
		snapshot: { tools: [], codemodeNamespaces: [], mcpToolNameToPiToolName: new Map(), piToolNameToMcpToolName: new Map() },
		takeQueuedToolRequests: vi.fn(() => []),
		resolveToolResults: vi.fn(async (toolResults: readonly ToolResultMessage[]) => {
			for (const result of toolResults) pending.delete(result.toolCallId);
			notifyPendingChanged();
		}),
		resolveToolResultsFromContext: vi.fn().mockResolvedValue(undefined),
		hasPendingToolCalls: () => pending.size > 0,
		onPendingToolCallsChanged: (listener) => {
			pendingListeners.add(listener);
			return () => {
				pendingListeners.delete(listener);
			};
		},
		hasPendingPiToolCallId: vi.fn((piToolCallId: string) => pending.has(piToolCallId)),
		isBridgeMcpToolCall: vi.fn(() => false),
		setOnToolRequest: vi.fn(),
		setDebugRecorder: vi.fn(),
		cancel: vi.fn(),
		dispose: vi.fn().mockResolvedValue(undefined),
	};
}

function makeCoordinator(options: { scopeKey?: string; idleDisposeMs?: number } = {}) {
	const deleteNativeToolDisplay = vi.fn();
	const abandonSessionAgent = vi.fn().mockResolvedValue(undefined);
	const coordinator = createCursorLiveRunCoordinator({
		getScopeKey: () => options.scopeKey ?? "scope-1",
		getIdleDisposeMs: () => options.idleDisposeMs ?? 10,
		deleteNativeToolDisplay,
		abandonSessionAgent,
	});
	return { coordinator, deleteNativeToolDisplay, abandonSessionAgent };
}

const liveRunsToRelease: CursorLiveRun[] = [];

function startRun(coordinator: ReturnType<typeof makeCoordinator>["coordinator"], options: { id?: string; scopeKey?: string; bridgeRun?: CursorPiToolBridgeRun; sessionBridgeRun?: CursorPiToolBridgeRun } = {}): CursorLiveRun {
	const run = coordinator.start({
		id: options.id ?? "cursor-replay-1",
		agent: makeAgent(),
		bridgeRun: options.bridgeRun,
		sessionBridgeRun: options.sessionBridgeRun,
		sessionAgentScopeKey: options.scopeKey,
		promptInputTokens: 12,
	});
	if (coordinator === cursorLiveRuns) liveRunsToRelease.push(run);
	return run;
}

function replayIdFromToolCallId(toolCallId: string): string | undefined {
	return /^(cursor-replay-\d+)-tool-\d+$/.exec(toolCallId)?.[1];
}

/** Simulates a run that already produced progress; stall-bounded waits only arm after first progress by design. */
function markRunProgressed(coordinator: ReturnType<typeof makeCoordinator>["coordinator"], run: CursorLiveRun): void {
	coordinator.queueEvent(run, { type: "thinking-completed" });
	coordinator.shiftEvent(run);
}

describe("cursor live run coordinator", () => {
	afterEach(async () => {
		for (const run of liveRunsToRelease.splice(0)) await cursorLiveRuns.release(run);
		resetCursorNativeReplayIdleDisposeMs();
		vi.unstubAllEnvs();
		vi.useRealTimers();
		vi.restoreAllMocks();
		expect(cursorLiveRuns.count()).toBe(0);
	});

	it.each([
		[undefined, 300_000],
		["", 300_000],
		[" \t", 300_000],
		["0", 300_000],
		["-1", 300_000],
		["+1", 300_000],
		["1.5", 300_000],
		[" 1", 300_000],
		["1 ", 300_000],
		["1\n", 300_000],
		["1e3", 300_000],
		["0x10", 300_000],
		["NaN", 300_000],
		["Infinity", 300_000],
		["2147483648", 300_000],
		["999999999999999999999", 300_000],
		["1", 1],
		["0001", 1],
		["900000", 900_000],
		["2147483647", 2_147_483_647],
	])("disposes an eligible run at the selected deadline for env %j (%i ms)", async (raw, expected) => {
		vi.stubEnv("PI_CURSOR_LIVE_RUN_IDLE_DISPOSE_MS", raw);
		resetCursorNativeReplayIdleDisposeMs();
		vi.useFakeTimers();
		const run = startRun(cursorLiveRuns, { scopeKey: "env-window" });
		const cancel = vi.fn().mockResolvedValue(undefined);
		cursorLiveRuns.attachSdkRun(run, { cancel });
		cursorLiveRuns.requestIdleDispose(run);
		await vi.advanceTimersByTimeAsync(expected - 1);
		expect(run.resources.kind).toBe("open");
		expect(cancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(run.resources.kind).not.toBe("open");
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("preserves override/reset precedence and immediate explicit release despite the maximum environment window", async () => {
		vi.stubEnv("PI_CURSOR_LIVE_RUN_IDLE_DISPOSE_MS", "900000");
		vi.useFakeTimers();
		setCursorNativeReplayIdleDisposeMs(2);
		const overridden = startRun(cursorLiveRuns, { id: "override", scopeKey: "override" });
		cursorLiveRuns.requestIdleDispose(overridden);
		await vi.advanceTimersByTimeAsync(1);
		expect(overridden.resources.kind).toBe("open");
		await vi.advanceTimersByTimeAsync(1);
		expect(overridden.resources.kind).not.toBe("open");
		resetCursorNativeReplayIdleDisposeMs();
		const configured = startRun(cursorLiveRuns, { id: "reset", scopeKey: "reset" });
		cursorLiveRuns.requestIdleDispose(configured);
		await vi.advanceTimersByTimeAsync(899_999);
		expect(configured.resources.kind).toBe("open");
		await vi.advanceTimersByTimeAsync(1);
		expect(configured.resources.kind).not.toBe("open");
		vi.stubEnv("PI_CURSOR_LIVE_RUN_IDLE_DISPOSE_MS", "2147483647");
		const bridge = makeBridgeRun("explicit-pending", ["question"]);
		const pending = startRun(cursorLiveRuns, { id: "explicit", scopeKey: "explicit", bridgeRun: bridge });
		cursorLiveRuns.requestIdleDispose(pending);
		await cursorLiveRuns.release(pending);
		expect(pending.resources.kind).toBe("released");
		expect(bridge.cancel).toHaveBeenCalledOnce();
	});

	it("matches context tool results after trailing user messages and ignores released runs", async () => {
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, { id: "cursor-replay-1" });
		const context = makeContext([
			{ role: "user", content: "run a tool", timestamp: 1 },
			{ role: "toolResult", toolCallId: "cursor-replay-1-tool-1", toolName: "read", content: [], isError: false, timestamp: 2 },
			{ role: "user", content: "and summarize it", timestamp: 3 },
		]);

		expect(hasTrailingUserMessagesAfterToolResults(context)).toBe(true);
		expect(coordinator.getPendingFromContext(context, replayIdFromToolCallId, run.sessionAgentScopeKey)).toBe(run);

		await coordinator.release(run);

		expect(coordinator.getPendingFromContext(context, replayIdFromToolCallId, run.sessionAgentScopeKey)).toBeUndefined();
	});

	it("drops bridge events whose pending call expired before tool emission", () => {
		const { coordinator } = makeCoordinator();
		const bridgeRun = makeBridgeRun("bridge-1", ["tool-live"]);
		const run = startRun(coordinator, { bridgeRun });
		for (const piToolCallId of ["tool-expired", "tool-live"]) {
			coordinator.queueEvent(run, {
				type: "bridge-tool",
				request: {
					runId: bridgeRun.id,
					bridgeCallId: `call-${piToolCallId}`,
					piToolCallId,
					piToolName: "read",
					mcpToolName: "pi__read",
					args: {},
				},
			});
		}

		expect(coordinator.collectBridgeToolBatch(run).map((request) => request.piToolCallId)).toEqual(["tool-live"]);
		expect(run.pendingEvents).toEqual([]);
	});

	it("does not emit an empty tool-use turn when every queued bridge call expired", async () => {
		// All events are queued before draining; this case does not test batch-settling time.
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const bridgeRun = makeBridgeRun("bridge-expired");
		const run = cursorLiveRuns.start({
			id: "expired-bridge-drain",
			agent: makeAgent(),
			bridgeRun,
			sessionAgentScopeKey: "expired-bridge-drain-scope",
			promptInputTokens: 1,
		});
		liveRunsToRelease.push(run);
		cursorLiveRuns.queueEvent(run, {
			type: "bridge-tool",
			request: {
				runId: bridgeRun.id,
				bridgeCallId: "expired-call",
				piToolCallId: "expired-tool",
				piToolName: "read",
				mcpToolName: "pi__read",
				args: {},
			},
		});
		cursorLiveRuns.settle(run, { kind: "finished", finalText: "done" });
		const stream = createAssistantMessageEventStream();
		const push = vi.spyOn(stream, "push");

		const outcome = await drainCursorLiveRunTurn(
			stream,
			makeAssistantMessage(""),
			makeModel(),
			makeContext(),
			run,
			0,
			{ mode: "emit" },
		);

		expect(outcome).toBe("stop");
		expect(push.mock.calls.map(([event]) => event.type)).not.toContain("toolcall_start");
		expect(push.mock.calls.some(([event]) => event.type === "done" && event.reason === "toolUse")).toBe(false);
	});

	it("indexes active runs per scope without letting an older release clear a newer run", async () => {
		const { coordinator } = makeCoordinator();
		const older = startRun(coordinator, { id: "older", scopeKey: "scope-a" });
		const newer = startRun(coordinator, { id: "newer", scopeKey: "scope-a" });
		const otherScope = startRun(coordinator, { id: "other", scopeKey: "scope-b" });

		expect(coordinator.getActiveForScope("scope-a")).toBe(newer);
		expect(coordinator.getActiveForScope("scope-b")).toBe(otherScope);

		await coordinator.release(older);

		expect(coordinator.getActiveForScope("scope-a")).toBe(newer);
		expect(coordinator.getActiveForScope("scope-b")).toBe(otherScope);
	});

	it("ignores future SDK turn usage after a split turn times out", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator);

		coordinator.ignoreFutureSdkTurnUsage(run);
		coordinator.queueEvent(run, { type: "text-delta", text: "next turn started" });
		coordinator.recordSdkTurnEnded(run, { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 });
		await vi.advanceTimersByTimeAsync(1000);
		coordinator.recordSdkTurnEnded(run, { inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8 });

		expect(coordinator.takeSdkTurnUsage(run)).toBeUndefined();
	});

	it("serializes run leases", async () => {
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator);
		const order: string[] = [];
		let releaseFirst: () => void = () => {};
		const entered = Promise.withResolvers<void>();

		const firstLease = coordinator.withRunLease(run, undefined, async () => {
			order.push("first-enter");
			entered.resolve();
			await new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			order.push("first-exit");
		});
		const secondLease = coordinator.withRunLease(run, undefined, async () => {
			order.push("second-enter");
		});

		await entered.promise;
		expect(order).toEqual(["first-enter"]);
		releaseFirst();
		await Promise.all([firstLease, secondLease]);

		expect(order).toEqual(["first-enter", "first-exit", "second-enter"]);
	});

	it("defers idle disposal while a run is leased", async () => {
		vi.useFakeTimers();
		const { coordinator, abandonSessionAgent } = makeCoordinator({ idleDisposeMs: 5 });
		const run = startRun(coordinator);
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		let releaseLease: () => void = () => {};
		const leaseWaiting = Promise.withResolvers<void>();

		const lease = coordinator.withRunLease(run, undefined, async () => {
			coordinator.requestIdleDispose(run);
			await vi.advanceTimersByTimeAsync(20);
			expect(coordinator.count()).toBe(1);
			expect(sdkCancel).not.toHaveBeenCalled();
			leaseWaiting.resolve();
			await new Promise<void>((resolve) => {
				releaseLease = resolve;
			});
		});

		await leaseWaiting.promise;
		releaseLease();
		await lease;
		await vi.advanceTimersByTimeAsync(4);
		expect(coordinator.count()).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() => expect(coordinator.count()).toBe(0));
		expect(sdkCancel).toHaveBeenCalledTimes(1);
		expect(abandonSessionAgent).toHaveBeenCalledWith("scope-1");
	});

	it("rearms an already requested full idle window after a lease without another disposal request", async () => {
		vi.useFakeTimers();
		const { coordinator, abandonSessionAgent } = makeCoordinator({ idleDisposeMs: 300_000 });
		const run = startRun(coordinator);
		const cancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel });
		try {
			coordinator.requestIdleDispose(run);
			await vi.advanceTimersByTimeAsync(100_000);
			await coordinator.withRunLease(run, undefined, async () => {
				await vi.advanceTimersByTimeAsync(600_001);
				expect(run.resources.kind).toBe("open");
				expect(cancel).not.toHaveBeenCalled();
			});
			await vi.advanceTimersByTimeAsync(299_999);
			expect(run.resources.kind).toBe("open");
			await vi.advanceTimersByTimeAsync(1);
			expect(run.resources.kind).not.toBe("open");
			expect(coordinator.count()).toBe(0);
			expect(cancel).toHaveBeenCalledOnce();
			expect(abandonSessionAgent).toHaveBeenCalledExactlyOnceWith("scope-1");
		} finally {
			await coordinator.release(run);
		}
	});

	it.each(["bridgeRun", "sessionBridgeRun"] as const)("defers configured idle disposal on %s until the last owned call settles, then restarts the full window", async (slot) => {
		vi.stubEnv("PI_CURSOR_LIVE_RUN_IDLE_DISPOSE_MS", "900000");
		resetCursorNativeReplayIdleDisposeMs();
		vi.useFakeTimers();
		const coordinator = cursorLiveRuns;
		let pending = 2;
		let notify = () => {};
		const unsubscribe = vi.fn();
		const bridge = makeBridgeRun("owned-question");
		bridge.hasPendingToolCalls = () => pending > 0;
		bridge.onPendingToolCallsChanged = (listener) => { notify = listener; return unsubscribe; };
		const run = startRun(coordinator, { [slot]: bridge, scopeKey: "owner" });
		const sibling = startRun(coordinator, { id: "sibling", scopeKey: "other-scope" });
		const pendingSibling = startRun(coordinator, {
			id: "pending-sibling", scopeKey: "pending-scope", bridgeRun: makeBridgeRun("other-bridge", ["other-call"]),
		});
		const cancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel });
		coordinator.requestIdleDispose(run);
		coordinator.requestIdleDispose(sibling);
		coordinator.requestIdleDispose(pendingSibling);
		await vi.advanceTimersByTimeAsync(900_001);
		expect(run.resources.kind).toBe("open");
		expect(sibling.resources.kind).not.toBe("open");
		expect(cancel).not.toHaveBeenCalled();
		pending = 1;
		notify();
		await vi.advanceTimersByTimeAsync(900_001);
		expect(run.resources.kind).toBe("open");
		pending = 0;
		notify();
		await vi.advanceTimersByTimeAsync(899_999);
		expect(run.resources.kind).toBe("open");
		await vi.advanceTimersByTimeAsync(1);
		expect(run.resources.kind).not.toBe("open");
		expect(pendingSibling.resources.kind).toBe("open");
		expect(cancel).toHaveBeenCalledOnce();
		expect(unsubscribe).toHaveBeenCalledOnce();
	});

	it("deduplicates identical bridge slots, rechecks silent pending state, and tolerates unsubscribe failures", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator({ idleDisposeMs: 5 });
		let pending = false;
		const unsubscribe = vi.fn(() => { throw new Error("detach failed"); });
		const bridge = makeBridgeRun("same-bridge");
		bridge.hasPendingToolCalls = () => pending;
		bridge.onPendingToolCallsChanged = vi.fn(() => unsubscribe);
		const run = startRun(coordinator, { bridgeRun: bridge, sessionBridgeRun: bridge });
		coordinator.requestIdleDispose(run);
		pending = true;
		await vi.advanceTimersByTimeAsync(10);
		expect(run.resources.kind).toBe("open");
		expect(bridge.onPendingToolCallsChanged).toHaveBeenCalledOnce();
		await coordinator.release(run);
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(bridge.cancel).toHaveBeenCalledOnce();
		expect(coordinator.count()).toBe(0);
	});

	it("cancels an armed idle timer when a call becomes pending and preserves explicit release", async () => {
		vi.stubEnv("PI_CURSOR_LIVE_RUN_IDLE_DISPOSE_MS", "5");
		resetCursorNativeReplayIdleDisposeMs();
		vi.useFakeTimers();
		const coordinator = cursorLiveRuns;
		let pending = false;
		let notify = () => {};
		const bridge = makeBridgeRun("owned-question");
		bridge.hasPendingToolCalls = () => pending;
		bridge.onPendingToolCallsChanged = (listener) => { notify = listener; return () => {}; };
		const run = startRun(coordinator, { bridgeRun: bridge, scopeKey: "explicit-release" });
		coordinator.requestIdleDispose(run);
		await vi.advanceTimersByTimeAsync(4);
		pending = true;
		notify();
		await vi.advanceTimersByTimeAsync(30);
		expect(run.resources.kind).toBe("open");
		await coordinator.release(run);
		expect(run.resources.kind).toBe("released");
		expect(bridge.cancel).toHaveBeenCalledOnce();
	});

	it("keeps emitted slow tool and question bridge work alive until the last matching result settles", async () => {
		const requests: CursorPiBridgeToolRequest[] = [];
		const pi = createBridgePiHarness({
			active: ["slow_tool", "cursor_ask_question"],
			tools: ["slow_tool", "cursor_ask_question"].map((name) => createTestToolInfo(name, Type.Object({}), name)),
		});
		const bridge = bridgeTestUtils.createRegistry(pi, {});
		const bridgeRun = await bridge.createRun({ onToolRequest: (request) => requests.push(request) });
		const client = new Client({ name: "pending-idle-regression", version: "1" });
		const transport = new StreamableHTTPClientTransport(new URL(getCursorPiBridgeMcpUrl(bridgeRun)));
		const { coordinator, abandonSessionAgent } = makeCoordinator({ idleDisposeMs: 300_000 });
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		let run: CursorLiveRun | undefined;
		try {
			await client.connect(transport);
			vi.useFakeTimers();
			const calls = ["slow_tool", "cursor_ask_question"].map((name) =>
				client.callTool({ name: `pi__${name}`, arguments: {} }, { timeout: 3_600_000 }).catch((error: unknown) => error),
			);
			await vi.waitFor(() => expect(requests).toHaveLength(2), { interval: 1 });
			run = startRun(coordinator, { bridgeRun, sessionBridgeRun: bridgeRun });
			coordinator.attachSdkRun(run, { cancel: sdkCancel });
			const ownedRun = run;
			await coordinator.withRunLease(run, undefined, async () => {
				for (const request of requests) coordinator.queueEvent(ownedRun, { type: "bridge-tool", request });
				expect(coordinator.collectBridgeToolBatch(ownedRun)).toEqual(requests);
				coordinator.requestIdleDispose(ownedRun);
			});
			await vi.advanceTimersByTimeAsync(600_000);
			expect(coordinator.getActiveForScope()?.id).toBe(run.id);
			expect(sdkCancel).not.toHaveBeenCalled();
			expect(abandonSessionAgent).not.toHaveBeenCalled();

			const result = (id: string) => ({
				role: "toolResult" as const, toolCallId: id, toolName: "slow_tool",
				content: [{ type: "text" as const, text: "same-run answer" }], isError: false, timestamp: 1,
			});
			for (const id of ["unrelated-call", requests[0].piToolCallId]) {
				const resolution = bridgeRun.resolveToolResults([result(id)]);
				await vi.advanceTimersByTimeAsync(0);
				await resolution;
			}
			await vi.advanceTimersByTimeAsync(600_000);
			expect(coordinator.getActiveForScope()?.id).toBe(run.id);
			expect(bridgeRun.hasPendingPiToolCallId(requests[1].piToolCallId)).toBe(true);
			const resolution = bridgeRun.resolveToolResults([result(requests[1].piToolCallId)]);
			await vi.advanceTimersByTimeAsync(0);
			await resolution;
			for (const call of calls) expect(await call).toMatchObject({ content: [{ type: "text", text: "same-run answer" }] });
			expect(coordinator.getActiveForScope()?.id).toBe(run.id);
			await vi.advanceTimersByTimeAsync(299_999);
			expect(sdkCancel).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(coordinator.count()).toBe(0);
			expect(sdkCancel).toHaveBeenCalledOnce();
			expect(abandonSessionAgent).toHaveBeenCalledExactlyOnceWith("scope-1");
		} finally {
			vi.useRealTimers();
			if (run) await coordinator.release(run);
			await client.close();
			await transport.close();
			await bridge.disposeAll();
		}
	});

	it("releases successful runs idempotently without abandoning pooled session resources", async () => {
		vi.useFakeTimers();
		const { coordinator, deleteNativeToolDisplay, abandonSessionAgent } = makeCoordinator({ idleDisposeMs: 5 });
		const bridgeRun = makeBridgeRun("non-session-bridge");
		const sessionBridgeRun = makeBridgeRun("session-bridge");
		const run = startRun(coordinator, { bridgeRun, sessionBridgeRun });
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		run.recordedToolDisplayIds.push("tool-1", "tool-2");
		const waitForProgress = coordinator.waitForProgress(run);

		coordinator.settle(run, { kind: "finished", finalText: "done" });
		await waitForProgress;
		await coordinator.release(run);
		await coordinator.release(run);
		await vi.advanceTimersByTimeAsync(10);

		expect(coordinator.count()).toBe(0);
		expect(deleteNativeToolDisplay).toHaveBeenCalledTimes(2);
		expect(deleteNativeToolDisplay).toHaveBeenCalledWith("tool-1");
		expect(deleteNativeToolDisplay).toHaveBeenCalledWith("tool-2");
		expect(bridgeRun.cancel).toHaveBeenCalledTimes(1);
		expect(bridgeRun.dispose).toHaveBeenCalledTimes(1);
		expect(sessionBridgeRun.setOnToolRequest).toHaveBeenCalledTimes(1);
		expect(sessionBridgeRun.setOnToolRequest).toHaveBeenCalledWith(undefined);
		expect(sessionBridgeRun.dispose).not.toHaveBeenCalled();
		expect(sdkCancel).not.toHaveBeenCalled();
		expect(abandonSessionAgent).not.toHaveBeenCalled();
	});

	it.each([
		{ label: "still running", settled: undefined, abandonsSdkRun: true },
		{ label: "cancelled", settled: { kind: "cancelled", abortMessage: "Cancelled: Cursor SDK run was cancelled." }, abandonsSdkRun: false },
		{ label: "failed", settled: { kind: "error", errorMessage: "run failed" }, abandonsSdkRun: false },
	] as const)("releases unsuccessful ($label) session-bridge runs idempotently and abandons the session agent", async ({ settled, abandonsSdkRun }) => {
		const { coordinator, deleteNativeToolDisplay, abandonSessionAgent } = makeCoordinator();
		const sessionBridgeRun = makeBridgeRun("session-bridge", ["pending-tool"]);
		const unsubscribe = vi.fn();
		sessionBridgeRun.onPendingToolCallsChanged = vi.fn(() => unsubscribe);
		const run = startRun(coordinator, { bridgeRun: sessionBridgeRun, sessionBridgeRun, scopeKey: "scope-error" });
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		const onAbandon = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		run.onAbandon = onAbandon;
		run.recordedToolDisplayIds.push("tool-1");
		if (settled) coordinator.settle(run, settled);
		const waitForProgress = coordinator.waitForProgress(run);

		await coordinator.release(run);
		await waitForProgress;
		await coordinator.release(run);

		expect(coordinator.count()).toBe(0);
		expect(deleteNativeToolDisplay).toHaveBeenCalledOnce();
		expect(sessionBridgeRun.cancel).toHaveBeenCalledTimes(1);
		expect(sessionBridgeRun.setOnToolRequest).toHaveBeenCalledWith(undefined);
		expect(sessionBridgeRun.onPendingToolCallsChanged).toHaveBeenCalledOnce();
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(sessionBridgeRun.dispose).not.toHaveBeenCalled();
		// Only a run still running at release is cancelled and recorded as abandoned usage.
		expect(sdkCancel).toHaveBeenCalledTimes(abandonsSdkRun ? 1 : 0);
		expect(onAbandon).toHaveBeenCalledTimes(abandonsSdkRun ? 1 : 0);
		expect(abandonSessionAgent).toHaveBeenCalledOnce();
		expect(abandonSessionAgent).toHaveBeenCalledWith("scope-error");
	});

	it.each([
		{ label: "completes", failure: undefined },
		{ label: "fails", failure: new Error("abandon failed") },
	])("gives every release caller the same completion and keeps the result when cleanup $label", async ({ failure }) => {
		const { coordinator, abandonSessionAgent } = makeCoordinator();
		const cleanup = Promise.withResolvers<void>();
		abandonSessionAgent.mockReturnValueOnce(cleanup.promise);
		const run = startRun(coordinator, { scopeKey: "scope-release" });
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		const settledCallers: string[] = [];
		const callRelease = (caller: string) => coordinator.release(run).then(
			() => { settledCallers.push(`${caller}: released`); },
			(error: unknown) => { settledCallers.push(`${caller}: ${error instanceof Error ? error.message : String(error)}`); },
		);

		const concurrentCallers = [callRelease("first"), callRelease("second")];
		await vi.waitFor(() => expect(abandonSessionAgent).toHaveBeenCalledOnce(), { interval: 1 });
		expect(run.resources.kind).toBe("releasing");
		expect(coordinator.count()).toBe(0);
		expect(settledCallers).toEqual([]);

		if (failure) cleanup.reject(failure);
		else cleanup.resolve();
		await Promise.all(concurrentCallers);
		const result = failure ? failure.message : "released";
		expect(settledCallers).toEqual([`first: ${result}`, `second: ${result}`]);
		expect(run.resources).toEqual({
			kind: "released",
			result: failure ? { status: "rejected", reason: failure } : { status: "fulfilled", value: undefined },
		});
		await callRelease("later");
		expect(settledCallers.at(-1)).toBe(`later: ${result}`);
		expect(sdkCancel).toHaveBeenCalledOnce();
		expect(abandonSessionAgent).toHaveBeenCalledOnce();
	});

	it("suppresses process-level SDK abort errors while cancelling an abandoned live run", async () => {
		const { coordinator, abandonSessionAgent } = makeCoordinator();
		const run = startRun(coordinator, { scopeKey: "scope-abort" });
		const sdkCancelError = makeCursorSdkAbortConnectError();
		const sdkCancel = vi.fn().mockImplementation(async () => {
			emitProcessEvent("uncaughtException", sdkCancelError, "uncaughtException");
			throw sdkCancelError;
		});
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		let listenerCalled = false;
		const listener = () => {
			listenerCalled = true;
		};
		process.once("uncaughtException", listener);

		try {
			await coordinator.release(run);
		} finally {
			process.removeListener("uncaughtException", listener);
		}

		expect(listenerCalled).toBe(false);
		expect(sdkCancel).toHaveBeenCalledOnce();
		expect(abandonSessionAgent).toHaveBeenCalledWith("scope-abort");
		expect(cursorSdkProcessGuardTestUtils.activeProviderTurnCount()).toBe(0);
	});

	it("matches bridge tool results when no native replay id is present", () => {
		const { coordinator } = makeCoordinator();
		const bridgeRun = makeBridgeRun("bridge-1", ["pi-call-1"]);
		const run = startRun(coordinator, { id: "bridge-1", bridgeRun });
		const context = makeContext([
			{ role: "user", content: "run bridge", timestamp: 1 },
			{ role: "toolResult", toolCallId: "pi-call-1", toolName: "read", content: [], isError: false, timestamp: 2 },
		]);

		expect(coordinator.getPendingFromContext(context, replayIdFromToolCallId, run.sessionAgentScopeKey)).toBe(run);
	});

	it("matches bridge tool results pending only on the session bridge", () => {
		const { coordinator } = makeCoordinator();
		const bridgeRun = makeBridgeRun("bridge-turn");
		const sessionBridgeRun = makeBridgeRun("bridge-session", ["pi-call-9"]);
		const run = startRun(coordinator, { id: "bridge-session", bridgeRun, sessionBridgeRun });
		const context = makeContext([
			{ role: "user", content: "run bridge", timestamp: 1 },
			{ role: "toolResult", toolCallId: "pi-call-9", toolName: "read", content: [], isError: false, timestamp: 2 },
		]);

		expect(coordinator.getPendingFromContext(context, replayIdFromToolCallId, run.sessionAgentScopeKey)).toBe(run);
	});

	it("cancels the attached SDK run and rejects waitForProgress when the stall watch expires", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		const wait = coordinator.waitForProgress(run, undefined, 1000);
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("resolves waitForProgress on progress before the stall watch expires", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		const wait = coordinator.waitForProgress(run, undefined, 1000);
		await vi.advanceTimersByTimeAsync(500);
		coordinator.queueEvent(run, { type: "text-delta", text: "hi" });
		await wait;
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();
	});

	it("aborts waitForProgress without firing the stall watch", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);
		const controller = new AbortController();

		const wait = coordinator.waitForProgress(run, controller.signal, 1000);
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunAbortError);
		controller.abort();
		await rejection;
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();
	});

	it("holds the stall watch while a bridge tool call executes, then arms a fresh window when it settles", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		let pending = true;
		let notify = () => {};
		const bridge = makeBridgeRun("stall-pending-bridge");
		bridge.hasPendingToolCalls = () => pending;
		bridge.onPendingToolCallsChanged = (listener) => {
			notify = listener;
			return () => {};
		};
		const run = startRun(coordinator, { bridgeRun: bridge });
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		const wait = coordinator.waitForProgress(run, undefined, 1000);
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunStallError);
		// No window runs while the tool is in flight: even far past 1000ms nothing fires.
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();

		// The tool result just went back to the executor; a fresh full window starts now.
		pending = false;
		notify();
		await vi.advanceTimersByTimeAsync(999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("disarms the stall watch when a bridge tool call starts mid-wait", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		let pending = false;
		let notify = () => {};
		const bridge = makeBridgeRun("stall-mid-wait-bridge");
		bridge.hasPendingToolCalls = () => pending;
		bridge.onPendingToolCallsChanged = (listener) => {
			notify = listener;
			return () => {};
		};
		const run = startRun(coordinator, { bridgeRun: bridge });
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		const wait = coordinator.waitForProgress(run, undefined, 1000);
		await vi.advanceTimersByTimeAsync(500);
		pending = true;
		notify();
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();

		coordinator.queueEvent(run, { type: "text-delta", text: "hi" });
		await wait;
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();
	});

	it("detaches the bridge pending listener when the wait settles", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
		const bridge = makeBridgeRun("stall-detach-bridge");
		bridge.onPendingToolCallsChanged = vi.fn(() => {
			const unsubscribe = vi.fn();
			unsubscribes.push(unsubscribe);
			return unsubscribe;
		});
		const run = startRun(coordinator, { bridgeRun: bridge });
		markRunProgressed(coordinator, run);

		const wait = coordinator.waitForProgress(run, undefined, 1000);
		coordinator.queueEvent(run, { type: "text-delta", text: "hi" });
		await wait;

		// start() subscribed once for idle dispose (detaches at release); the wait's
		// own subscription must detach when the wait settles.
		expect(bridge.onPendingToolCallsChanged).toHaveBeenCalledTimes(2);
		expect(unsubscribes[0]).not.toHaveBeenCalled();
		expect(unsubscribes[1]).toHaveBeenCalledOnce();
	});

	it("holds the stall watch while a Cursor-side tool call executes, then arms a fresh window when it settles", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		// The executor announced a native shell with `sleep 20`: it emits no stream event
		// for its whole lifetime, which is exactly the shape that was cancelled as a wedge.
		coordinator.beginNativeToolCall(run, "Shell_0_0227f832-957a1", Date.now() + 60_000);
		const wait = coordinator.waitForProgress(run, undefined, 1000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();

		// The result went back to the executor; the follow-up silence is what the watch bounds.
		coordinator.endNativeToolCall(run, "Shell_0_0227f832-957a1");
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("re-arms a full window when a Cursor-side tool settles instead of firing on a stale timer", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		const wait = coordinator.waitForProgress(run, undefined, 1000);
		await vi.advanceTimersByTimeAsync(800);
		// A tool starting mid-wait must cancel the running 1000ms timer, not pause it.
		coordinator.beginNativeToolCall(run, "shell-mid-wait", Date.now() + 60_000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();

		coordinator.endNativeToolCall(run, "shell-mid-wait");
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
	});

	it("resumes the stall watch when a Cursor-side tool outlives its own declared timeout", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		// `timeout: 2000` plus the 30s grace: a completion that never arrives must not
		// keep the watch disarmed for the rest of the run.
		coordinator.beginNativeToolCall(run, "shell-dead", Date.now() + 32_000);
		const wait = coordinator.waitForProgress(run, undefined, 1000);
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(31_999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await vi.advanceTimersByTimeAsync(1000);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("does not release a run with a Cursor-side tool still in flight", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const release = vi.spyOn(coordinator, "release");
		const run = startRun(coordinator, {});
		coordinator.beginNativeToolCall(run, "shell-in-flight", Date.now() + 60_000);

		coordinator.requestIdleDispose(run);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(release).not.toHaveBeenCalled();

		coordinator.endNativeToolCall(run, "shell-in-flight");
		await vi.advanceTimersByTimeAsync(10);
		expect(release).toHaveBeenCalledOnce();
		await coordinator.release(run);
	});

	it("re-bases a Cursor-side call's disarm when the fuller args carry the real timeout", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		// `partial-tool-call` streams args as they are generated and has no timeout yet,
		// so the first bound is the generic cap; `tool-call-started` then carries the
		// real `timeout`. The later, shorter bound must replace the earlier one.
		coordinator.beginNativeToolCall(run, "shell-partial", Date.now() + 630_000);
		const wait = coordinator.waitForProgress(run, undefined, 1000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();

		coordinator.beginNativeToolCall(run, "shell-partial", Date.now() + 32_000);
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(31_999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await vi.advanceTimersByTimeAsync(1000);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("releases a run whose Cursor-side call never reported completion", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const release = vi.spyOn(coordinator, "release");
		const run = startRun(coordinator, {});

		// Its declared bound already lapsed: the completion was lost with the stream, so
		// the entry is stale and must not park idle dispose forever.
		coordinator.beginNativeToolCall(run, "shell-lost", Date.now() - 1);
		coordinator.requestIdleDispose(run);
		await vi.advanceTimersByTimeAsync(10);
		expect(release).toHaveBeenCalledOnce();
		await coordinator.release(run);
	});

	it("clears in-flight Cursor-side calls when the run settles", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const release = vi.spyOn(coordinator, "release");
		const run = startRun(coordinator, {});
		coordinator.beginNativeToolCall(run, "shell-cancelled", Date.now() + 600_000);

		// Cancelled mid-tool: no completion event will ever arrive for that call.
		coordinator.settle(run, { kind: "cancelled", abortMessage: "cancelled" });
		expect(run.nativeToolCallsInFlight.size).toBe(0);
		await vi.advanceTimersByTimeAsync(10);
		expect(release).toHaveBeenCalledOnce();
		await coordinator.release(run);
	});

	it("tracks a Cursor-side tool from its partial announcement through completion", async () => {
		const run = startRun(cursorLiveRuns, {});
		const turnCoordinator = new CursorSdkTurnCoordinator({
			stream: createAssistantMessageEventStream(),
			partial: makeAssistantMessage(""),
			cwd: process.cwd(),
			useNativeToolReplay: false,
			nativeReplayId: "cursor-replay-1",
			textDeltas: [],
			liveRun: run,
		});
		const toolCall = { name: "shell", args: { command: "sleep 20", timeout: 30_000 } };
		const delta = (update: unknown) => turnCoordinator.handleDelta(update as InteractionUpdate);

		// Arg streaming alone already proves the call is executing.
		delta({ type: "partial-tool-call", callId: "Shell_0_partial", modelCallId: "model-1", toolCall });
		expect(run.nativeToolCallsInFlight.has("Shell_0_partial")).toBe(true);

		delta({
			type: "tool-call-completed",
			callId: "Shell_0_partial",
			modelCallId: "model-1",
			toolCall: {
				...toolCall,
				result: { status: "success", value: { exitCode: 0, signal: "", stdout: "done", stderr: "", executionTime: 20_000 } },
			},
		});
		expect(run.nativeToolCallsInFlight.has("Shell_0_partial")).toBe(false);
		await cursorLiveRuns.release(run);
	});

	it("never tracks a bridged MCP call as native, even when partial args arrive before its identity", async () => {
		const bridge = makeBridgeRun("bridge-mcp-partial");
		// Bridge identity needs args.toolName, which only streams in later.
		bridge.isBridgeMcpToolCall = vi.fn((toolCall: unknown) =>
			typeof (toolCall as { args?: { toolName?: unknown } }).args?.toolName === "string");
		const run = startRun(cursorLiveRuns, { bridgeRun: bridge });
		const turnCoordinator = new CursorSdkTurnCoordinator({
			stream: createAssistantMessageEventStream(),
			partial: makeAssistantMessage(""),
			cwd: process.cwd(),
			useNativeToolReplay: false,
			nativeReplayId: "cursor-replay-1",
			textDeltas: [],
			liveRun: run,
		});
		const delta = (update: unknown) => turnCoordinator.handleDelta(update as InteractionUpdate);
		const partialArgs = { providerIdentifier: "pi_tools", args: { code: "await searchTools()" } };
		const fullArgs = { ...partialArgs, toolName: "pi__codemode" };

		// Partial args cannot identify the destination yet; an MCP envelope must not be
		// tracked here, or a wedged bridged call would disarm the stall watch for 3600s.
		delta({ type: "partial-tool-call", callId: "chatcmpl-tool-540330", modelCallId: "model-1", toolCall: { name: "mcp", args: partialArgs } });
		expect(run.nativeToolCallsInFlight.has("chatcmpl-tool-540330")).toBe(false);

		// Started carries the full identity and routes the call to the bridge.
		delta({ type: "tool-call-started", callId: "chatcmpl-tool-540330", modelCallId: "model-1", toolCall: { name: "mcp", args: fullArgs } });
		expect(run.nativeToolCallsInFlight.has("chatcmpl-tool-540330")).toBe(false);

		// No completion ever arrives (the call wedged before reaching the bridge):
		// nothing may linger in the native in-flight map.
		expect(run.nativeToolCallsInFlight.size).toBe(0);
		await cursorLiveRuns.release(run);
	});

	it("still tracks a genuine Cursor-side MCP call from its tool-call-started", async () => {
		const run = startRun(cursorLiveRuns, {});
		const turnCoordinator = new CursorSdkTurnCoordinator({
			stream: createAssistantMessageEventStream(),
			partial: makeAssistantMessage(""),
			cwd: process.cwd(),
			useNativeToolReplay: false,
			nativeReplayId: "cursor-replay-1",
			textDeltas: [],
			liveRun: run,
		});
		const delta = (update: unknown) => turnCoordinator.handleDelta(update as InteractionUpdate);
		const toolCall = { name: "mcp", args: { providerIdentifier: "cursor_mcp", toolName: "cursor_ide_search", args: {} } };

		delta({ type: "partial-tool-call", callId: "Mcp_0", modelCallId: "model-1", toolCall });
		expect(run.nativeToolCallsInFlight.has("Mcp_0")).toBe(false);

		delta({ type: "tool-call-started", callId: "Mcp_0", modelCallId: "model-1", toolCall });
		expect(run.nativeToolCallsInFlight.has("Mcp_0")).toBe(true);

		delta({
			type: "tool-call-completed",
			callId: "Mcp_0",
			modelCallId: "model-1",
			toolCall: { ...toolCall, result: { status: "success", value: { matches: [] } } },
		});
		expect(run.nativeToolCallsInFlight.has("Mcp_0")).toBe(false);
		await cursorLiveRuns.release(run);
	});

	it("leaves the pre-first-progress window unbounded, then arms the stall watch after first progress", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });

		// The send→first-event window belongs to the send-path watchdog: no stall fire here.
		const firstWait = coordinator.waitForProgress(run, undefined, 1000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();
		coordinator.queueEvent(run, { type: "text-delta", text: "hi" });
		await firstWait;
		coordinator.shiftEvent(run);

		// Mid-turn waits on a proven-live run are bounded.
		const secondWait = coordinator.waitForProgress(run, undefined, 1000);
		const rejection = expect(secondWait).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("holds the stall watch while a session bridge tool call executes", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		let pending = true;
		let notify = () => {};
		const bridge = makeBridgeRun("stall-session-bridge");
		bridge.hasPendingToolCalls = () => pending;
		bridge.onPendingToolCallsChanged = (listener) => {
			notify = listener;
			return () => {};
		};
		const run = startRun(coordinator, { sessionBridgeRun: bridge });
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);

		const wait = coordinator.waitForProgress(run, undefined, 1000);
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(5000);
		expect(sdkCancel).not.toHaveBeenCalled();
		pending = false;
		notify();
		await vi.advanceTimersByTimeAsync(1000);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("fails a mid-turn drain that makes no progress instead of hanging until manual abort", async () => {
		vi.useFakeTimers();
		vi.stubEnv("PI_CURSOR_LIVE_RUN_STALL_TIMEOUT_MS", "1000");
		const run = cursorLiveRuns.start({
			id: "stalled-drain",
			agent: makeAgent(),
			sessionAgentScopeKey: "stalled-drain-scope",
			promptInputTokens: 1,
		});
		liveRunsToRelease.push(run);
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		cursorLiveRuns.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(cursorLiveRuns, run);
		const stream = createAssistantMessageEventStream();

		const drain = drainCursorLiveRunTurn(stream, makeAssistantMessage(""), makeModel(), makeContext(), run, 0, { mode: "emit" });
		const rejection = expect(drain).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
		expect(sdkCancel).toHaveBeenCalledOnce();
	});

	it("keeps a silent drain waiting when the stall timeout is disabled", async () => {
		vi.useFakeTimers();
		vi.stubEnv("PI_CURSOR_LIVE_RUN_STALL_TIMEOUT_MS", "0");
		const run = cursorLiveRuns.start({
			id: "unbounded-drain",
			agent: makeAgent(),
			sessionAgentScopeKey: "unbounded-drain-scope",
			promptInputTokens: 1,
		});
		liveRunsToRelease.push(run);
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		cursorLiveRuns.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(cursorLiveRuns, run);
		const controller = new AbortController();
		const stream = createAssistantMessageEventStream();

		const drain = drainCursorLiveRunTurn(stream, makeAssistantMessage(""), makeModel(), makeContext(), run, 0, { mode: "emit", signal: controller.signal });
		const rejection = expect(drain).rejects.toThrowError(CursorLiveRunAbortError);
		await vi.advanceTimersByTimeAsync(60000);
		expect(sdkCancel).not.toHaveBeenCalled();
		controller.abort();
		await rejection;
		expect(sdkCancel).not.toHaveBeenCalled();
	});

	it("does not arm the stall watch when the timeout is 0", async () => {
		vi.useFakeTimers();
		const { coordinator } = makeCoordinator();
		const run = startRun(coordinator, {});
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		coordinator.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(coordinator, run);
		const controller = new AbortController();

		const wait = coordinator.waitForProgress(run, controller.signal, 0);
		const rejection = expect(wait).rejects.toThrowError(CursorLiveRunAbortError);
		await vi.advanceTimersByTimeAsync(60000);
		expect(sdkCancel).not.toHaveBeenCalled();
		controller.abort();
		await rejection;
		expect(sdkCancel).not.toHaveBeenCalled();
	});

	it("releases a stalled run so the next prompt does not drain the stale error outcome", async () => {
		vi.useFakeTimers();
		vi.stubEnv("PI_CURSOR_LIVE_RUN_STALL_TIMEOUT_MS", "1000");
		const run = cursorLiveRuns.start({
			id: "stalled-pre-send",
			agent: makeAgent(),
			sessionAgentScopeKey: "stalled-pre-send-scope",
			promptInputTokens: 1,
		});
		liveRunsToRelease.push(run);
		cursorLiveRuns.attachSdkRun(run, { cancel: vi.fn().mockResolvedValue(undefined) });
		markRunProgressed(cursorLiveRuns, run);
		const stream = createAssistantMessageEventStream();

		const drain = drainExistingCursorLiveRunBeforeSend(
			stream,
			makeAssistantMessage(""),
			makeModel(),
			makeContext(),
			undefined,
			undefined,
			"stalled-pre-send-scope",
		);
		const rejection = expect(drain).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(1000);
		await rejection;
		expect(cursorLiveRuns.getActiveForScope("stalled-pre-send-scope")).toBeUndefined();
	});

	it("resolves the bridge result, then fails the pre-send drain when the run still makes no progress", async () => {
		vi.useFakeTimers();
		vi.stubEnv("PI_CURSOR_LIVE_RUN_STALL_TIMEOUT_MS", "1000");
		const bridgeRun = makeBridgeRun("bridge-stall", ["pi-call-1"]);
		const run = cursorLiveRuns.start({
			id: "bridge-stall-run",
			agent: makeAgent(),
			bridgeRun,
			sessionAgentScopeKey: "bridge-stall-scope",
			promptInputTokens: 1,
		});
		liveRunsToRelease.push(run);
		const sdkCancel = vi.fn().mockResolvedValue(undefined);
		cursorLiveRuns.attachSdkRun(run, { cancel: sdkCancel });
		markRunProgressed(cursorLiveRuns, run);
		const context = makeContext([
			{ role: "user", content: "run bridge", timestamp: 1 },
			{ role: "toolResult", toolCallId: "pi-call-1", toolName: "codemode", content: [], isError: false, timestamp: 2 },
		]);
		const stream = createAssistantMessageEventStream();

		const drain = drainExistingCursorLiveRunBeforeSend(
			stream,
			makeAssistantMessage(""),
			makeModel(),
			context,
			undefined,
			undefined,
			"bridge-stall-scope",
		);
		const rejection = expect(drain).rejects.toThrowError(CursorLiveRunStallError);
		await vi.advanceTimersByTimeAsync(999);
		expect(sdkCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
		expect(bridgeRun.resolveToolResults).toHaveBeenCalledOnce();
		// Once by the stall timer, again by the drain catch releasing the wedged run.
		expect(sdkCancel).toHaveBeenCalled();
		expect(cursorLiveRuns.getActiveForScope("bridge-stall-scope")).toBeUndefined();
	});
});
