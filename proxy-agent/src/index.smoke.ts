/**
 * Proxy agent smoke test — 真实 HTTP/WS 往返、认证、去重、心跳、生命周期。
 * 运行于 Node，无需 Electron。
 */

import { request } from "node:http";
import wsModule, { type WebSocket as WsClient } from "ws";
const WebSocket = wsModule;
import { ProxyAgentServer, DEDUP_WINDOW_MS } from "./index.js";
import { sessionFilePath } from "./session-file.js";
import { existsSync } from "node:fs";

function httpInvoke(address: string, token: string, body: unknown): Promise<{ status: number; json: any }> {
  const [host, port] = address.split(":");
  return new Promise((resolve, reject) => {
    const req = request({ host, port: Number(port), method: "POST", path: "/invoke", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(data || "{}") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

function wsConnect(address: string, token: string): Promise<WsClient> {
  const ws = new WebSocket(`ws://${address}/ws?token=${token}`);
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function wsOnce(ws: WsClient, type: string): Promise<any> {
  return new Promise((resolve) => {
    const handler = (raw: string) => {
      const msg = JSON.parse(raw);
      if (msg.type === type || msg.channel) {
        ws.off("message", handler);
        resolve(msg);
      }
    };
    ws.on("message", handler);
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ── 1. 启动 + 认证 + invoke 往返 + 去重 ──
{
  const server = new ProxyAgentServer({ idleTimeoutMs: 60_000 }, { onInvoke: async (params) => ({ echoed: params }) });
  const { address, token } = await server.listen();
  if (!address.startsWith("127.0.0.1:")) throw new Error("default bind must be 127.0.0.1");

  // 认证拒绝
  const bad = await httpInvoke(address, "wrong-token", { requestId: "r0", params: {} });
  if (bad.status !== 401) throw new Error("invalid token must be rejected");

  // invoke 往返
  const ok = await httpInvoke(address, token, { requestId: "r1", params: { x: 1 } });
  if (!ok.json.ok || ok.json.data.echoed.x !== 1) throw new Error("invoke round-trip failed");

  // 去重：同 requestId 重放返回缓存
  const replay = await httpInvoke(address, token, { requestId: "r1", params: { x: 2 } });
  if (replay.json.data.echoed.x !== 1) throw new Error("dedup replay must return cached response");

  await server.shutdown("smoke done");
  if (server.sessionState !== "exited") throw new Error("shutdown must reach exited state");
}

// ── 2. WS stream 五态 + subscribe 广播 + 心跳 ──
{
  const server = new ProxyAgentServer({ idleTimeoutMs: 60_000, heartbeatIntervalMs: 50, heartbeatMissLimit: 3 }, {
    onStream: async function* (request, signal) {
      if (request.domain !== "ide" || request.action !== "composer") {
        throw new Error(`stream request must carry domain/action, got ${request.domain}:${request.action}`);
      }
      for (let i = 0; i < 3; i++) {
        if (signal.aborted) return;
        yield { step: i };
      }
    },
  });
  const { address, token } = await server.listen();
  const ws = await wsConnect(address, token);

  // stream 五态
  ws.send(JSON.stringify({ type: "stream", requestId: "s1", domain: "ide", action: "composer", params: {} }));
  const events: string[] = [];
  await new Promise<void>((resolve) => {
    const handler = (raw: string) => {
      const msg = JSON.parse(raw);
      if (msg.requestId === "s1") events.push(msg.type);
      if (msg.type === "end") { ws.off("message", handler); resolve(); }
    };
    ws.on("message", handler);
  });
  if (events.join(",") !== "start,data,data,data,end") throw new Error(`stream sequence wrong: ${events.join(",")}`);

  // subscribe 广播
  ws.send(JSON.stringify({ type: "subscribe", channel: "ide:lsp:diagnostics" }));
  await new Promise((r) => setTimeout(r, 20));
  const broadcastPromise = wsOnce(ws, "__broadcast__");
  server.broadcastEvent("ide", "lsp:diagnostics", { errors: 1 });
  const event = await broadcastPromise;
  if (event.channel !== "ide:lsp:diagnostics" || event.payload.errors !== 1) throw new Error("broadcast failed");

  // 心跳：server ping → client pong（ws 库自动响应我们的协议消息需手动）
  const pongPromise = wsOnce(ws, "pong");
  await new Promise((r) => setTimeout(r, 120)); // 等待 server ping
  ws.send(JSON.stringify({ type: "pong" }));
  // 触发一次 ping/pong 往返验证
  ws.send(JSON.stringify({ type: "ping" }));
  await pongPromise;

  ws.close();
  await server.shutdown("smoke done");
}

// ── 3. 心跳失效触发优雅收尾 ──
{
  let shutdownCalled = false;
  const server = new ProxyAgentServer({ idleTimeoutMs: 60_000, heartbeatIntervalMs: 30, heartbeatMissLimit: 2 }, {
    onShutdown: async () => { shutdownCalled = true; },
  });
  const { address, token } = await server.listen();
  const ws = await wsConnect(address, token);
  // 客户端不响应 ping → 心跳失效 → shutdown
  await waitFor(() => server.sessionState === "exited", 3000);
  if (!shutdownCalled) throw new Error("onShutdown handler must be called");
  if (ws.readyState !== WebSocket.CLOSED) throw new Error("client must be closed on shutdown");
}

// ── 4. idle 超时退出 ──
{
  const server = new ProxyAgentServer({ idleTimeoutMs: 100 });
  await server.listen();
  await waitFor(() => server.sessionState === "exited", 2000);
}

// ── 5. grace 宽限重连 ──
{
  const server = new ProxyAgentServer({ idleTimeoutMs: 60_000, gracePeriodMs: 300 });
  const { address, token } = await server.listen();
  const ws1 = await wsConnect(address, token);
  ws1.close();
  await new Promise((r) => setTimeout(r, 50));
  if (server.sessionState === "exited") throw new Error("grace period must allow reconnect");
  const ws2 = await wsConnect(address, token);
  if (server.sessionState !== "connected") throw new Error("reconnect must restore connected state");
  ws2.close();
  await waitFor(() => server.sessionState === "exited", 2000);
}

// ── 6. 非 retryable 过期重放返回 CONFLICT ──
{
  const server = new ProxyAgentServer({ idleTimeoutMs: 60_000 }, { onInvoke: async () => ({ n: 1 }) });
  const { address, token } = await server.listen();
  await httpInvoke(address, token, { requestId: "nr1", params: {}, options: { retryable: false } });
  // 手动让缓存过期
  const entry = (server as unknown as { dedup: Map<string, { expiresAt: number }> }).dedup.get("nr1");
  if (entry) entry.expiresAt = Date.now() - DEDUP_WINDOW_MS - 1;
  const conflict = await httpInvoke(address, token, { requestId: "nr1", params: {}, options: { retryable: false } });
  if (conflict.status !== 409) throw new Error("expired non-retryable replay must return 409");
  await server.shutdown("smoke done");
}

// ── 7. session 文件生命周期 ──
{
  if (existsSync(sessionFilePath())) throw new Error("session file must not exist before CLI run");
}

// ── 8. printReady 协议（agent-host-remote-packaging 2.1：行含 pid=，deployer parseProxyReady 可解析）──
{
  const { printReady } = await import("./session-file.js");
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (l: string) => { lines.push(l); };
  printReady({ address: "127.0.0.1:41235", token: "tok-x", pid: 4242, startedAt: new Date().toISOString() });
  console.log = origLog;
  const ready = lines.find((l) => l.startsWith("PROXY_READY"));
  if (!ready) throw new Error("printReady must emit PROXY_READY line");
  // 与 agent-host-remote deployer 的 parseProxyReady 正则对齐：address/token/pid 三字段
  const m = ready.match(/PROXY_READY address=([\d.]+:\d+) token=(\S+) pid=(\d+)/);
  if (!m) throw new Error(`PROXY_READY line must match deployer regex, got: ${ready}`);
  if (m[3] !== "4242") throw new Error("pid field mismatch");
  if (!sessionFilePath().includes(".agent-proxy")) throw new Error(`session path must be ~/.agent-proxy/state/, got: ${sessionFilePath()}`);
}

console.log("proxy-agent smoke passed");
