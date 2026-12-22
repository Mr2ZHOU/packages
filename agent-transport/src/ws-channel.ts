/**
 * WS 模式 ManagedTransportChannel — 连接 Unix Proxy agent 的客户端通道。
 *
 * 实现 agent-transport 的 ManagedTransportChannel 契约：
 * - connect：ws://host:port/ws?token= 握手认证 + 能力协商
 * - sessionScoped 重连：500ms/1s/2s/4s 有限重试（总时长 < 30s 去重窗口），
 *   预算耗尽进入终态 disconnected-final（代理已退出，需重新 SSH 启动）
 * - 订阅自动恢复：重连成功后重新发送 subscribe 消息
 * - JSON 协议心跳：按 HeartbeatPolicy 周期发送 ping，missed 次数超限判定断线
 * - 断线期间请求排队，重连后自动重放（requestId 幂等保证不重复执行）
 */

import WebSocket from "ws";
import type { ManagedTransportChannel as ManagedChannelContract } from "./index.js";
import type {
  CapabilitySet,
  ConnectionEvents,
  HeartbeatPolicy,
  ReconnectPolicy,
  TransportEndpoint,
} from "./index.js";

/** 客户端连接状态：connecting → connected → reconnecting → disconnected-final */
export type WsChannelState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  /** 终态：重试预算耗尽，代理已退出，需手动重启 */
  | "disconnected-final";

export const SESSION_RECONNECT_BACKOFF_MS = [500, 1_000, 2_000, 4_000];

export const DEFAULT_HEARTBEAT: HeartbeatPolicy = {
  intervalMs: 5_000,
  missedBeforeDisconnect: 3,
};

export const DEFAULT_RECONNECT: ReconnectPolicy = {
  initialBackoffMs: 500,
  maxBackoffMs: 4_000,
  maxAttempts: 4,
  sessionScoped: true,
};

/** 终态错误语义：与「网络故障」区分，提示用户重新 SSH 启动代理 */
export const AGENT_GONE_MESSAGE = "代理已退出，请重新 SSH 启动 (proxy agent exited; restart via SSH)";

const CAPABILITIES: CapabilitySet = {
  protocolVersion: "1.0",
  primitives: ["invoke", "stream", "subscribe"],
  features: [],
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PendingRequest {
  payload: unknown;
}

export interface WsChannelOptions {
  /** Bearer token（PROXY_READY 行或 session.json 中获取） */
  token: string;
  heartbeat?: Partial<HeartbeatPolicy>;
  reconnect?: Partial<ReconnectPolicy>;
}

export class WsManagedTransportChannel implements ManagedChannelContract {
  private ws: WebSocket | null = null;
  private _state: WsChannelState = "idle";
  private _pending: PendingRequest[] = [];
  private readonly subscriptions = new Set<string>();
  private heartbeatPolicy: HeartbeatPolicy;
  private reconnectPolicy: ReconnectPolicy;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private missedHeartbeats = 0;
  private events: Partial<ConnectionEvents> = {};
  private endpoint: TransportEndpoint | null = null;
  private options: WsChannelOptions;
  private disposed = false;

  constructor(options: WsChannelOptions) {
    this.options = options;
    this.heartbeatPolicy = { ...DEFAULT_HEARTBEAT, ...options.heartbeat };
    this.reconnectPolicy = { ...DEFAULT_RECONNECT, ...options.reconnect };
  }

  get isConnected(): boolean {
    return this._state === "connected" && this.ws?.readyState === WebSocket.OPEN;
  }

  get state(): WsChannelState {
    return this._state;
  }

  get pendingRequestCount(): number {
    return this._pending.length;
  }

  configure(policy: { heartbeat?: HeartbeatPolicy; reconnect?: ReconnectPolicy }): void {
    if (policy.heartbeat) this.heartbeatPolicy = policy.heartbeat;
    if (policy.reconnect) this.reconnectPolicy = policy.reconnect;
  }

  /**
   * 连接代理；失败按策略有限重试，预算耗尽进入终态 disconnected-final
   * 并抛出 AGENT_GONE_MESSAGE（与网络故障语义区分）。
   */
  async connect(endpoint: TransportEndpoint, events: Partial<ConnectionEvents> = {}): Promise<CapabilitySet> {
    this.endpoint = endpoint;
    this.events = events;
    this.disposed = false;
    this._state = "connecting";
    const maxRetries = this.maxRetries();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.dialOnce(endpoint);
      } catch {
        if (this.disposed) throw new Error(AGENT_GONE_MESSAGE);
        if (attempt >= maxRetries) {
          this._state = "disconnected-final";
          this.events.onDisconnected?.(AGENT_GONE_MESSAGE);
          throw new Error(AGENT_GONE_MESSAGE);
        }
        this._state = "reconnecting";
        await sleep(this.backoffFor(attempt));
        if (this.disposed) throw new Error(AGENT_GONE_MESSAGE);
      }
    }
  }

  async disconnect(reason = "client disconnect"): Promise<void> {
    this.disposed = true;
    this.stopHeartbeat();
    if (this.ws) {
      this.ws.close(1000, reason);
      this.ws = null;
    }
    this._state = "idle";
  }

  /** 发送消息；断线时排队（重连后自动重放） */
  send(payload: unknown): void {
    if (this.isConnected && this.ws) {
      this.ws.send(JSON.stringify(payload));
      return;
    }
    this._pending.push({ payload });
  }

  /** 订阅广播通道；记录以便重连后自动恢复 */
  subscribe(channel: string): void {
    this.subscriptions.add(channel);
    this.send({ type: "subscribe", channel });
  }

  unsubscribe(channel: string): void {
    this.subscriptions.delete(channel);
    this.send({ type: "unsubscribe", channel });
  }

  /** 触发服务端 stream；返回 requestId 供 abort 使用 */
  requestStream(requestId: string, domain: string, action: string, params: unknown): void {
    this.send({ type: "stream", requestId, domain, action, params });
  }

  abortStream(requestId: string): void {
    this.send({ type: "abort", requestId });
  }

  // ── 内部 ──

  private wsUrl(endpoint: TransportEndpoint): string {
    const address = endpoint.address.replace(/^https?:\/\//, "");
    return `ws://${address}/ws?token=${encodeURIComponent(this.options.token)}`;
  }

  /** sessionScoped：重试次数受去重窗口约束；maxAttempts=0 表示无限重试 */
  private maxRetries(): number {
    const max = this.reconnectPolicy.maxAttempts;
    if (max === 0) return Number.POSITIVE_INFINITY;
    return this.reconnectPolicy.sessionScoped
      ? Math.min(max, SESSION_RECONNECT_BACKOFF_MS.length)
      : max;
  }

  private backoffFor(attempt: number): number {
    return Math.min(this.reconnectPolicy.initialBackoffMs * 2 ** attempt, this.reconnectPolicy.maxBackoffMs);
  }

  /** 单次连接尝试：成功 resolve 能力集，失败 reject（不做内部重试） */
  private dialOnce(endpoint: TransportEndpoint): Promise<CapabilitySet> {
    return new Promise<CapabilitySet>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl(endpoint));
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        ws.removeAllListeners();
        reject(err);
      };

      ws.once("open", () => {
        if (settled) return;
        settled = true;
        this.ws = ws;
        this._state = "connected";
        this.missedHeartbeats = 0;
        this.attachWsHandlers(ws);
        this.startHeartbeat();
        // 重连后恢复订阅
        for (const channel of this.subscriptions) {
          ws.send(JSON.stringify({ type: "subscribe", channel }));
        }
        // 重放断线期间排队的请求
        const pending = this._pending.splice(0);
        for (const item of pending) {
          ws.send(JSON.stringify(item.payload));
        }
        this.events.onConnected?.();
        resolve(CAPABILITIES);
      });

      ws.once("error", fail);
      ws.once("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
        fail(new Error(`handshake rejected: ${res.statusCode ?? "unknown"}`));
      });
    });
  }

  private attachWsHandlers(ws: WebSocket): void {
    ws.on("message", (raw: WebSocket.RawData) => {
      let msg: { type?: string };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      if (msg.type === "pong") {
        this.missedHeartbeats = 0;
        return;
      }
    });
    ws.on("close", (code: number, reason: Buffer) => {
      this.stopHeartbeat();
      this.ws = null;
      if (this.disposed) return;
      const reasonText = reason.toString() || `closed ${code}`;
      if (this.reconnectPolicy.sessionScoped) {
        // 服务端主动关闭（如 shutdown / 心跳失效）：有限重连，代理已退出则终态
        void this.retryFromClose(reasonText);
      } else {
        this._state = "idle";
        this.events.onDisconnected?.(reasonText);
      }
    });
    ws.on("error", () => {
      /* close 事件随后触发，统一在 close 处理 */
    });
  }

  /** 连接建立后被服务端断开：按策略有限重连，预算耗尽进入终态（不抛出） */
  private async retryFromClose(reason: string): Promise<void> {
    if (!this.endpoint || this.disposed) return;
    const maxRetries = this.maxRetries();
    for (let attempt = 0; ; attempt++) {
      try {
        await this.dialOnce(this.endpoint);
        return; // 重连成功，会话继续
      } catch {
        if (this.disposed) return;
        if (attempt >= maxRetries) {
          this._state = "disconnected-final";
          this.events.onDisconnected?.(AGENT_GONE_MESSAGE);
          return;
        }
        this._state = "reconnecting";
        await sleep(this.backoffFor(attempt));
        if (this.disposed) return;
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatPolicy.intervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.missedHeartbeats += 1;
      this.ws.send(JSON.stringify({ type: "ping" }));
      if (this.missedHeartbeats > this.heartbeatPolicy.missedBeforeDisconnect) {
        // 心跳失效：服务端同样会判定并收尾；客户端主动断开
        this.ws.close(4000, "heartbeat lost");
      }
    }, this.heartbeatPolicy.intervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
