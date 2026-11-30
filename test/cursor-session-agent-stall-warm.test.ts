import { beforeEach, describe, expect, it, vi } from "vitest";
import { __testUtils as resumeTestUtils } from "../src/cursor-session-agent-resume.js";
import {
	acquireSessionCursorAgent,
	disposeSessionCursorAgent,
	__testUtils as sessionAgentTestUtils,
} from "../src/cursor-session-agent.js";
import { __testUtils as cursorSessionScopeTestUtils } from "../src/cursor-session-scope.js";
import {
	hasCursorStreamStallWarmAgent,
	startCursorStreamStallWatchdog,
} from "../src/cursor-stream-stall-watchdog.js";
import { installCursorSessionStoreMock } from "./helpers/cursor-session-store.js";

describe("cursor-session-agent stall warm lifecycle", () => {
	beforeEach(async () => {
		installCursorSessionStoreMock();
		cursorSessionScopeTestUtils.reset();
		resumeTestUtils.reset();
		await sessionAgentTestUtils.disposeAllSessionCursorAgents();
		vi.clearAllMocks();
	});

	it("clears the agent's warm stall record when the pooled instance is disposed", async () => {
		const agentId = "agent-warm-dispose";
		cursorSessionScopeTestUtils.set("/tmp/project", "/tmp/sessions/test.jsonl");
		const params = {
			apiKey: "test-key",
			agentMode: "agent" as const,
			cwd: "/tmp/project",
			modelSelection: { id: "composer-2.5" },
			createAgent: vi.fn().mockResolvedValue({ agentId, [Symbol.asyncDispose]: vi.fn().mockResolvedValue(undefined) }),
		};
		const acquired = await acquireSessionCursorAgent(params);
		expect(acquired.agent.agentId).toBe(agentId);

		const watchdog = startCursorStreamStallWatchdog({
			timeoutMs: 60_000,
			agentId,
			getRun: () => undefined,
			onStallBeforeRun: vi.fn(),
		});
		watchdog.noteProgress();
		expect(hasCursorStreamStallWarmAgent(agentId)).toBe(true);

		// A resumed agent re-pays cold executor init, so disposal must restore the
		// first-send window for the next send under this agent id.
		await disposeSessionCursorAgent(acquired.scopeKey);
		expect(hasCursorStreamStallWarmAgent(agentId)).toBe(false);
	});
});
