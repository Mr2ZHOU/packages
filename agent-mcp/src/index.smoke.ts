import { createMcpServer, toMcpRunnerTool, toMcpTool } from "./index.js";

const tool = toMcpTool({
  definition: { name: "smoke", description: "smoke", input_schema: { type: "object", properties: {}, required: [] } },
  execute: async () => ({ success: true, data: "ok" }),
});
if (tool.name !== "smoke") throw new Error("MCP tool name mismatch");

const runnerTool = toMcpRunnerTool({
  name: "runner-smoke",
  description: "runner smoke",
  inputSchema: { type: "object", properties: {}, required: [] },
  execute: async () => ({ success: true, data: "runner-ok" }),
});
const runnerResult = await runnerTool.execute({});
if (!runnerResult.success || runnerResult.data !== "runner-ok") throw new Error("RunnerTool adaptation failed");

const server = createMcpServer({ name: "smoke", version: "1" });
server.registerTool({
  definition: { name: "slow", description: "slow", input_schema: { type: "object", properties: {}, required: [] } },
  execute: async () => new Promise((resolve) => setTimeout(() => resolve({ success: true, data: "late" }), 100)),
});
const pending = server.listTools()[0].execute({});
await server.close();
const cancelled = await pending;
if (cancelled.success || cancelled.error !== "operation cancelled") throw new Error("MCP cancellation mismatch");
