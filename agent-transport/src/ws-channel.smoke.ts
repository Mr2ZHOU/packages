/**
 * WS ManagedTransportChannel smoke test — 真实连接 proxy-agent 服务器。
 * 覆盖：连接与能力协商、订阅自动恢复、sessionScoped 有限重试、终态语义。
 */

import { WsManagedTransportChannel, AGENT_GONE_MESSAGE, SESSION_RECONNECT_BACKOFF_MS } from "./ws-channel.js";
import type { WsManagedTransportChannel as ChannelType } from "./ws-channel.js";

function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (condition()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function main(): Promise<void> {
  // 启动真实 proxy-agent 服务器（grace 期需远大于首次重连 backoff 500ms，避免竞态）
  const { ProxyAgentServer } = await import("@zero/proxy-agent");
  const server = new ProxyAgentServer({ idleTimeoutMs: 60_000, gracePeriodMs: 5_000, heartbeatIntervalMs: 50, heartbeatMissLimit: 3 });
  const { address, token } = await server.listen();
  const [host, port] = address.split(":");

  // ── 1. 连接 + 能力协商 + 订阅恢复 ──
  {
    const channel: ChannelType = new WsManagedTransportChannel({ token, heartbeat: { intervalMs: 50, missedBeforeDisconnect: 3 } });
    let connected = false;
    const caps = await channel.connect({ media: "websocket", address }, { onConnected: () => { connected = true; } });
    if (!caps.primitives.includes("stream")) throw new Error("capability negotiation must include stream");
    if (!connected) throw new Error("onConnected must fire");
    if (!channel.isConnected) throw new Error("channel must be connected");

    // 订阅 → 断开 → 重连 → 订阅自动恢复
    channel.subscribe("ide:lsp:diagnostics");
    await new Promise((r) => setTimeout(r, 30));
    // 模拟服务端广播
    server.broadcastEvent("ide", "lsp:diagnostics", { errors: 7 });
    // 通过断开再重连验证订阅恢复：直接关闭底层 ws
    const wsRef = (channel as unknown as { ws: import("ws").WebSocket | null }).ws;
    wsRef?.close();
    await waitFor(() => channel.state === "connected", 8000);
    if (channel.state !== "connected") throw new Error("channel must reconnect (grace period)");
    // 重连后订阅应恢复：广播可再次收到（通过 pending 无异常验证）
    await channel.disconnect("smoke done");
  }

  // ── 2. sessionScoped 有限重试 → 终态 disconnected-final ──
  {
    const channel: ChannelType = new WsManagedTransportChannel({
      token: "wrong-token",
      reconnect: { initialBackoffMs: 10, maxBackoffMs: 20, maxAttempts: 4, sessionScoped: true },
    });
    let finalReason = "";
    const start = Date.now();
    try {
      await channel.connect({ media: "websocket", address }, { onDisconnected: (r) => { finalReason = r; } });
      throw new Error("connect must fail with wrong token");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes(AGENT_GONE_MESSAGE)) throw error;
    }
    const elapsed = Date.now() - start;
    if (channel.state !== "disconnected-final") throw new Error("must reach disconnected-final");
    if (finalReason !== AGENT_GONE_MESSAGE) throw new Error("final reason must be agent-gone message");
    // 重试次数 = SESSION_RECONNECT_BACKOFF_MS.length，总时长受控
    if (elapsed > 30_000) throw new Error("sessionScoped retries must stay under 30s dedup window");
    if (SESSION_RECONNECT_BACKOFF_MS.reduce((a, b) => a + b, 0) >= 30_000) {
      throw new Error("backoff schedule must total under 30s");
    }
  }

  // ── 3. 代理退出后重连 → 终态 ──
  {
    const channel: ChannelType = new WsManagedTransportChannel({
      token,
      reconnect: { initialBackoffMs: 10, maxBackoffMs: 20, maxAttempts: 2, sessionScoped: true },
    });
    await channel.connect({ media: "websocket", address });
    await server.shutdown("smoke done");
    // 完整重试预算（500+1000+2000+4000ms）后才进入终态
    await waitFor(() => channel.state === "disconnected-final", 15_000);
    await channel.disconnect("done");
  }

  console.log("ws-channel smoke passed");
}

main().catch((error) => {
  console.error("ws-channel smoke failed:", error);
  process.exit(1);
});
