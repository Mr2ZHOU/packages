import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRunner, RunOptions } from "@zero/agent-types";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";
import type { OrchestratorRole } from "../role-contract.js";

const role: OrchestratorRole = {
  name: "chief", displayName: "Chief", description: "", persona: "", tools: [], skills: [], rules: [],
  canDelegate: false, canBeDelegated: true, canHandoff: [], canAskUser: false,
};
const callbacks = { onToken() {}, onToolCall() {}, onToolResult() {} };

test("history precedes the current prompt exactly once, including context", async () => {
  let captured: RunOptions | undefined;
  const runner: AgentRunner = { name: "fake", async run(opts) { captured = opts; return { finalText: "ok", toolCalls: [] }; } };
  const orchestrator = new Orchestrator({
    registry: { getAgent: () => role, getAllAgents: () => [role] }, teamLog: new NoopTeamLog(),
    defaultMaxRounds: 3, runnerFactory: () => runner, buildToolMap: () => new Map(),
  });
  const history = [{ role: "user" as const, content: "first" }, { role: "assistant" as const, content: "answer" }];
  await orchestrator.runRole({ role, prompt: "new", context: "reference", history, callbacks, depth: 0, chain: [] });
  assert.deepEqual(captured?.messages, [...history, { role: "user", content: "new\n\n## 上下文\nreference" }]);
  assert.equal(history.length, 2);
  await orchestrator.runRole({ role, prompt: "first", callbacks, depth: 0, chain: [] });
  assert.deepEqual(captured?.messages, [{ role: "user", content: "first" }]);
});
