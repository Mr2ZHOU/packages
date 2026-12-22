// McpStdioClient 单元测试 — mock stdio 子进程覆盖：握手/枚举/调用/超时/崩溃/错误路径。
// 运行：node dist/__tests__/stdio-client.test.mjs（构建后 mock server 随 dist 拷贝见 tsconfig）
import { spawnSync } from "node:child_process";
import { McpStdioClient, externalMcpTool, extractToolPayload } from "../index.js";

const MOCK = new URL("./mock-mcp-server.mjs", import.meta.url).pathname;
let passed = 0;
function ok(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  passed++;
  console.log(`  ✓ ${msg}`);
}

// ── 1. 握手 + 枚举 + 调用往返 ──
{
  const client = new McpStdioClient({ command: process.execPath, args: [MOCK], requestTimeoutMs: 5000 });
  await client.start();
  ok(client.running, "client running after start");

  const tools = await client.listTools();
  ok(tools.length === 1 && tools[0].name === "ocr", "tools/list returns mock ocr tool");

  const result = await client.callTool("ocr", { image_path: "/tmp/x.png" });
  const payload = extractToolPayload(result);
  ok(payload.full_text === "MOCK TEXT", "tools/call structuredContent roundtrip");
  ok(Array.isArray(payload.text_lines) && payload.text_lines[0].conf === 0.98, "text_lines shape preserved");

  // externalMcpTool 适配：成功路径
  const tool = externalMcpTool(client, tools[0]);
  const r1 = await tool.execute({ image_path: "/tmp/y.png" });
  ok(r1.success === true && (r1.data as Record<string, unknown>).full_text === "MOCK TEXT", "externalMcpTool success path");

  // externalMcpTool 适配：isError 路径（缺参数）
  const r2 = await tool.execute({});
  ok(r2.success === false && typeof r2.error === "string", "externalMcpTool isError path");

  client.close();
  ok(!client.running, "client closed");
}

// ── 2. 请求超时 ──
{
  const client = new McpStdioClient({ command: process.execPath, args: [MOCK, "slow"], requestTimeoutMs: 500 });
  await client.start();
  let timedOut = false;
  try {
    await client.callTool("ocr", { image_path: "/tmp/x.png" });
  } catch (e) {
    timedOut = String(e).includes("timeout");
  }
  ok(timedOut, "request timeout rejects");
  client.close();
}

// ── 3. 进程崩溃 reject 在途请求 ──
{
  const client = new McpStdioClient({ command: process.execPath, args: [MOCK, "crash-after-init"], startupTimeoutMs: 5000 });
  await client.start();
  // crash-after-init 模式 50ms 后退出；先等进程退出，再发起调用（应立即 reject 而非悬挂）
  await new Promise((r) => setTimeout(r, 200));
  let rejected = false;
  try {
    await client.callTool("ocr", { image_path: "/tmp/x.png" }, 5000);
  } catch (e) {
    rejected = String(e).includes("exited") || String(e).includes("not running");
  }
  ok(rejected, "request rejected after process exit");
  client.close();
}

// ── 4. spawn 失败（命令不存在）──
{
  const client = new McpStdioClient({ command: "/nonexistent-binary-xyz", startupTimeoutMs: 3000 });
  let failed = false;
  try {
    await client.start();
  } catch {
    failed = true;
  }
  ok(failed, "spawn failure surfaces on start()");
}

// ── 5. 未知方法返回错误 ──
{
  const client = new McpStdioClient({ command: process.execPath, args: [MOCK], requestTimeoutMs: 5000 });
  await client.start();
  // 未知工具：mock server 返回 isError=true 的 tool_result（MCP 语义）→ externalMcpTool 转 success:false
  const tool = externalMcpTool(client, { name: "nope", description: "missing", inputSchema: { type: "object" } });
  const r = await tool.execute({});
  ok(r.success === false && typeof r.error === "string", "unknown tool surfaces isError as failed result");
  client.close();
}

console.log(`ℹ pass ${passed}/${passed} stdio-client tests`);
