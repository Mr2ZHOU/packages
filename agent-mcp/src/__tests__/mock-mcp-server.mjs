// Mock MCP stdio server — 供 stdio-client 单测使用（模拟 annotation-ocr 响应形状）。
// 用法：node mock-mcp-server.mjs [mode]
// mode: normal（默认）| slow（每请求延迟 3s，测超时）| crash-after-init（握手后退出）
import readline from "node:readline";

const mode = process.argv[2] ?? "normal";

const TOOLS = [
  {
    name: "ocr",
    description: "Mock OCR tool",
    inputSchema: {
      type: "object",
      properties: { image_path: { type: "string" }, lang: { type: "string" } },
      required: ["image_path"],
    },
  },
];

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin });
let initDone = false;

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    initDone = true;
    reply(id, {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "mock-ocr", version: "0.0.0" },
    });
    if (mode === "crash-after-init") setTimeout(() => process.exit(9), 50);
    return;
  }
  if (method === "notifications/initialized") return;
  if (!initDone) return;

  if (method === "tools/list") {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const run = () => {
      if (params.name === "ocr") {
        const p = params.arguments ?? {};
        if (typeof p.image_path !== "string") {
          reply(id, { content: [{ type: "text", text: JSON.stringify({ error: "missing image_path" }) }], isError: true });
          return;
        }
        reply(id, {
          structuredContent: {
            image: p.image_path,
            full_text: "MOCK TEXT",
            text_lines: [{ text: "MOCK TEXT", conf: 0.98, bbox: [1, 2, 3, 4] }],
          },
        });
        return;
      }
      reply(id, { content: [{ type: "text", text: "unknown tool" }], isError: true });
    };
    if (mode === "slow") setTimeout(run, 3000);
    else run();
    return;
  }
  // 未知方法：标准 JSON-RPC error（测乱序/错误路径）
  reply(id, { error: { code: -32601, message: `method not found: ${method}` } });
});
