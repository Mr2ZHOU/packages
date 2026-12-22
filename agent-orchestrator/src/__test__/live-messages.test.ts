import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentRunner, RunnerLiveMessages, RunOptions } from "@zero/agent-types";
import type { OrchestratorRole } from "../role-contract.js";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";

const role: OrchestratorRole = { name: "agent", displayName: "Agent", description: "", persona: "", tools: [], skills: [], rules: [], canDelegate: false, canBeDelegated: false, canHandoff: [], canAskUser: false };

test("live messages are opt-in and forwarded only when supplied", async () => {
  const options: RunOptions[] = [];
  const runner: AgentRunner = { name: "mock", async run(input) { options.push(input); return { finalText: "done", toolCalls: [] }; } };
  const orchestrator = new Orchestrator({ registry: { getAgent: () => undefined, getAllAgents: () => [] }, teamLog: new NoopTeamLog(), defaultMaxRounds: 2, runnerFactory: () => runner, buildToolMap: () => new Map() });
  const common = { role, prompt: "hello", callbacks: { onToken() {}, onToolCall() {}, onToolResult() {} }, depth: 0, chain: [] };
  const live: RunnerLiveMessages = { async reserve() { return []; }, async acknowledge() {}, async release() {}, async closeIfIdle() { return true; } };
  await orchestrator.runRole(common);
  await orchestrator.runRole({ ...common, liveMessages: live });
  assert.equal("liveMessages" in options[0]!, false);
  assert.equal(options[1]!.liveMessages, live);
});
