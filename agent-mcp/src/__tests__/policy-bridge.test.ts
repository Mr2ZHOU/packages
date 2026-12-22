// policyBridge 审批通道单测（platform-integration-gaps tasks 2.5）—
// 覆盖：Bridge allow → 执行；Bridge deny / 抛异常 / 未注入 → 拒绝；五参数透传。
// 运行：node dist/__tests__/policy-bridge.test.mjs（构建后）
import { strict as assert } from "node:assert";
import { toMcpTool } from "../index.js";
import type { PolicyEngine, PolicyResult } from "@zero/agent-security";
import type { RunnerTool } from "@zero/agent-types";

let passed = 0;
function ok(cond: unknown, msg: string): void {
  assert.ok(cond, msg);
  passed++;
  console.log(`  ✓ ${msg}`);
}

/** 可编程 policy 引擎：按脚本返回决策 */
function makePolicy(decision: PolicyResult["decision"], assessedRisk = "medium"): PolicyEngine {
  return {
    evaluate: async () => ({
      decision,
      reason: "test-policy",
      hardGate: false,
      assessedRisk: assessedRisk as PolicyResult["assessedRisk"],
      policyVersion: "0",
    }),
  } as unknown as PolicyEngine;
}

/** 最小 RunnerTool：记录是否真的执行 */
function makeTool() {
  let executed = 0;
  const tool: RunnerTool = {
    name: "file_write",
    description: "test tool",
    inputSchema: { type: "object", properties: {}, required: [] },
    execute: async () => {
      executed++;
      return { success: true, data: "executed" };
    },
  };
  return { tool, ran: () => executed > 0 };
}

// ── 1. MCP toMcpTool：Bridge allow → 执行 ──
{
  const { tool, ran } = makeTool();
  const mcp = toMcpTool(
    { definition: { name: tool.name, description: tool.description, input_schema: tool.inputSchema }, execute: tool.execute },
    undefined,
    makePolicy("prompt"),
    async () => "allow",
  );
  const r = await mcp.execute({ path: "/tmp/a.txt" });
  ok(r.success === true, "bridge allow → tool executes");
  ok(ran(), "tool logic actually ran");
}

// ── 2. Bridge deny → 拒绝，工具未执行 ──
{
  const { tool, ran } = makeTool();
  const mcp = toMcpTool(
    { definition: { name: tool.name, description: tool.description, input_schema: tool.inputSchema }, execute: tool.execute },
    undefined,
    makePolicy("prompt"),
    async () => "deny",
  );
  const r = await mcp.execute({});
  ok(r.success === false && String(r.error).includes("approval bridge"), "bridge deny → rejected");
  ok(!ran(), "tool logic did not run");
}

// ── 3. Bridge 抛异常 → fail-closed 拒绝 ──
{
  const { tool, ran } = makeTool();
  const mcp = toMcpTool(
    { definition: { name: tool.name, description: tool.description, input_schema: tool.inputSchema }, execute: tool.execute },
    undefined,
    makePolicy("prompt"),
    async () => {
      throw new Error("ui crashed");
    },
  );
  const r = await mcp.execute({});
  ok(r.success === false && String(r.error).includes("fail-closed"), "bridge throw → fail-closed reject");
  ok(!ran(), "tool logic did not run on bridge failure");
}

// ── 4. 未注入 Bridge → fail-closed 拒绝（现行为不变）──
{
  const { tool, ran } = makeTool();
  const mcp = toMcpTool(
    { definition: { name: tool.name, description: tool.description, input_schema: tool.inputSchema }, execute: tool.execute },
    undefined,
    makePolicy("prompt"),
  );
  const r = await mcp.execute({});
  ok(r.success === false && String(r.error).includes("no approval channel"), "no bridge → fail-closed (unchanged)");
  ok(!ran(), "tool logic did not run");
}

// ── 5. Bridge 收到五参数（operation/risk/reason/toolName/input）──
{
  const { tool } = makeTool();
  let captured: Record<string, unknown> | null = null;
  const mcp = toMcpTool(
    { definition: { name: tool.name, description: tool.description, input_schema: tool.inputSchema }, execute: tool.execute },
    undefined,
    makePolicy("prompt", "high"),
    async (p) => {
      captured = { ...p };
      return "allow";
    },
  );
  await mcp.execute({ path: "/etc/hosts" });
  ok(captured !== null, "bridge was called");
  const c = captured as unknown as Record<string, unknown>;
  ok(c.operation === "file_write", "operation = policy action");
  ok(c.risk === "high", "risk = assessedRisk from engine");
  ok(c.reason === "test-policy", "reason = policy reason");
  ok(c.toolName === "file_write", "toolName passed");
  ok(JSON.stringify(c.input) === JSON.stringify({ path: "/etc/hosts" }), "input passed");
}

// ── 6. allow 决策不触发 Bridge ──
{
  const { tool, ran } = makeTool();
  let bridgeCalled = false;
  const mcp = toMcpTool(
    { definition: { name: tool.name, description: tool.description, input_schema: tool.inputSchema }, execute: tool.execute },
    undefined,
    makePolicy("allow"),
    async () => {
      bridgeCalled = true;
      return "deny";
    },
  );
  const r = await mcp.execute({});
  ok(r.success === true && !bridgeCalled, "allow decision bypasses bridge");
  ok(ran(), "tool executed on allow");
}

console.log(`ℹ pass ${passed}/${passed} policy-bridge tests`);
