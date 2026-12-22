import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRunner, RunOptions } from "@zero/agent-types";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";
import type { OrchestratorRole } from "../role-contract.js";

const chief: OrchestratorRole = {
  name: "chief",
  displayName: "Chief",
  description: "Coordinator",
  persona: "Chief persona",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: true,
  canBeDelegated: false,
  canHandoff: [],
  canAskUser: false,
};

const ops: OrchestratorRole = {
  name: "ops",
  displayName: "Ops",
  description: "Ops specialist",
  persona: "Ops persona",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: false,
  canBeDelegated: true,
  canHandoff: [],
  canAskUser: false,
};

const callbacks = { onToken() {}, onToolCall() {}, onToolResult() {} };

test("resolveRoleSystemSuffix runs once per runRole and propagates to delegated sub-roles", async () => {
  const capturedSystems = new Map<string, string>();
  const resolverCalls: Array<{ role: string; depth: number; kind?: string; prompt: string }> = [];

  const orchestrator = new Orchestrator({
    registry: {
      getAgent: (name) => (name === "chief" ? chief : name === "ops" ? ops : undefined),
      getAllAgents: () => [chief, ops],
    },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 3,
    buildToolMap: () => new Map(),
    resolveRoleSystemSuffix: async (ctx) => {
      resolverCalls.push({ role: ctx.role.name, depth: ctx.depth, kind: ctx.kind, prompt: ctx.prompt });
      return `[MEMORY:${ctx.role.name}:depth=${ctx.depth}:kind=${ctx.kind ?? "top"}]`;
    },
    runnerFactory: (role): AgentRunner => ({
      name: `fake-${role.name}`,
      async run(opts: RunOptions) {
        capturedSystems.set(role.name, opts.system);
        if (role.name === "chief") {
          const delegateTool = opts.tools.find((t) => t.name === "delegate");
          assert.ok(delegateTool, "chief should have delegate tool");
          await delegateTool.execute({ role: "ops", task: "检查生产日志" });
        }
        return { finalText: `done:${role.name}`, toolCalls: [] };
      },
    }),
  });

  await orchestrator.runRole({
    role: chief,
    prompt: "排查生产问题",
    callbacks,
    depth: 0,
    chain: [],
  });

  assert.equal(resolverCalls.length, 2);
  assert.deepEqual(resolverCalls[0], { role: "chief", depth: 0, kind: undefined, prompt: "排查生产问题" });
  assert.deepEqual(resolverCalls[1], { role: "ops", depth: 1, kind: "delegate", prompt: "检查生产日志" });
  assert.match(capturedSystems.get("chief") ?? "", /\[MEMORY:chief:depth=0:kind=top\]/);
  assert.match(capturedSystems.get("ops") ?? "", /\[MEMORY:ops:depth=1:kind=delegate\]/);
});

test("resolveRoleSystemSuffix failure degrades gracefully without blocking runRole", async () => {
  let ran = false;
  const orchestrator = new Orchestrator({
    registry: { getAgent: () => chief, getAllAgents: () => [chief] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 3,
    buildToolMap: () => new Map(),
    resolveRoleSystemSuffix: async () => {
      throw new Error("memory unavailable");
    },
    runnerFactory: () => ({
      name: "fake",
      async run() {
        ran = true;
        return { finalText: "ok", toolCalls: [] };
      },
    }),
  });

  const res = await orchestrator.runRole({
    role: chief,
    prompt: "hello",
    callbacks,
    depth: 0,
    chain: [],
  });
  assert.equal(ran, true);
  assert.equal(res.finalText, "ok");
});
