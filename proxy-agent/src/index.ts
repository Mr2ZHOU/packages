/**
 * Proxy agent server core — 会话级代理的传输与生命周期实现。
 *
 * 实现 agent-transport 的 TransportServer 契约：
 * - HTTP POST /invoke：Bearer 认证 + 30s 去重窗口
 * - WebSocket /ws?token=：stream 五态推送、subscribe 广播、JSON 协议心跳
 * - 生命周期：listening → connected → exiting → exited
 * - 优雅收尾：广播通知 → onShutdown handler → 关闭监听 → exit
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import wsModule, { WebSocketServer } from "ws";
type WebSocket = import("ws").WebSocket;
type WebSocketServerType = import("ws").WebSocketServer;
import type { ProxyAgentOptions, ProxySessionState } from "@zero/agent-transport";

// session-file 导出面（agent-entry 导入面，agent-host-remote-packaging 2.3）
export * from "./session-file.js";

type ProxyAgentOptionsAlias = ProxyAgentOptions;

export const DEDUP_WINDOW_MS = 30_000;
const WS_OPEN = 1; // ws readyState OPEN
export const DEFAULT_OPTIONS: Omit<ProxyAgentOptions, "bindAddress"> = {
  idleTimeoutMs: 5 * 60_000,
  gracePeriodMs: 60_000,
  heartbeatIntervalMs: 5_000,
  heartbeatMissLimit: 3,
};

export type InvokeHandlerFn = (params: unknown, signal?: AbortSignal) => Promise<unknown>;
/**
 * stream handler：request 形状对齐 agent-transport TransportServer 契约
 * （{ requestId, domain, action, params }）——domain/action 是路由字段，
 * 宿主（HostAssembly.attachToProxy）按它分派到 domain handler；
 * params 是业务参数。真机 E2E 6.3 实证：只传 params 会丢路由字段。
 */
export type StreamHandlerFn = (request: { requestId: string; domain: string; action: string; params: unknown }, signal: AbortSignal) => AsyncIterable<unknown>;
/**
 * 优雅收尾 handler：宿主终止运行中任务并落盘状态。
 *
 * 落盘格式与 agent-runtime 的 TaskSnapshot 对齐
 * （见 openspec/changes/agent-runtime-impl/ specs/task-hosting）：
 * 宿主应把运行中任务的 TaskSnapshot（含 anthropicSession.sessionId 或
 * messages 快照）持久化到 TaskStore，使代理重启后可 resume。
 */
export type ShutdownHandlerFn = (reason: string) => Promise<void>;

interface DedupEntry {
  response: unknown;
  expiresAt: number;
  executed: boolean;
}

interface ClientConnection {
  ws: WebSocket;
  /** 是否为首个认证连接（可执行 invoke/stream） */
  primary: boolean;
  missedHeartbeats: number;
}

export interface ProxyServerHandlers {
  onInvoke?: InvokeHandlerFn;
  onStream?: StreamHandlerFn;
  /** 优雅收尾时调用：宿主终止任务并落盘状态 */
  onShutdown?: ShutdownHandlerFn;
}

export class ProxyAgentServer {
  private state: ProxySessionState = "listening";
  private httpServer: Server | null = null;
  private wss: WebSocketServerType | null = null;
  private readonly clients = new Set<ClientConnection>();
  private readonly dedup = new Map<string, DedupEntry>();
  private readonly activeInvokes = new Set<AbortController>();
  private readonly activeStreams = new Map<string, AbortController>();
  private readonly subscriptions = new Map<string, Set<ClientConnection>>();
  private token = "";
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private dedupSweeper: ReturnType<typeof setInterval> | null = null;
  private readonly handlers: ProxyServerHandlers;
  readonly options: ProxyAgentOptions;
  readonly address = { host: "", port: 0 };

  constructor(options: Partial<ProxyAgentOptions>, handlers: ProxyServerHandlers = {}) {
    this.options = { ...DEFAULT_OPTIONS, bindAddress: "127.0.0.1", ...options } as ProxyAgentOptions;
    this.handlers = handlers;
  }

  get sessionState(): ProxySessionState {
    return this.state;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** 启动监听；返回 address + token（与 TransportServer 契约一致） */
  async listen(options?: Partial<ProxyAgentOptions>): Promise<{ address: string; token: string }> {
    if (options) Object.assign(this.options, options);
    this.token = randomBytes(32).toString("base64url");

    this.httpServer = createServer((req, res) => void this.handleHttp(req, res));
    const wss = new WebSocketServer({
      server: this.httpServer,
      // 握手期认证：token 错误直接拒绝 upgrade（HTTP 401），客户端收到 unexpected-response
      verifyClient: (info: { req: { url?: string } }) => {
        const url = new URL(info.req.url ?? "/", "http://localhost");
        return url.pathname === "/ws" && url.searchParams.get("token") === this.token;
      },
    });
    this.wss = wss;
    wss.on("connection", (ws, req) => this.handleConnection(ws, req as IncomingMessage));

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once("error", reject);
      this.httpServer!.listen(this.options.port ?? 0, this.options.bindAddress, () => resolve());
    });
    const addr = this.httpServer.address();
    if (typeof addr === "object" && addr) {
      this.address.host = addr.address;
      this.address.port = addr.port;
    }

    this.state = "listening";
    this.armIdleTimer();
    this.dedupSweeper = setInterval(() => this.sweepDedup(), 5_000);
    return { address: `${this.options.bindAddress}:${this.address.port}`, token: this.token };
  }

  /** 优雅关闭：通知 → onShutdown → 关闭监听（不调用 process.exit，由 CLI 决定） */
  async shutdown(reason = "shutdown requested"): Promise<void> {
    if (this.state === "exiting" || this.state === "exited") return;
    this.state = "exiting";
    this.clearTimers();

    // ① 广播 shutdown 通知
    this.broadcastEvent("__server__", "server-shutting-down", { reason });
    // ② 终止运行中任务 + 宿主落盘
    for (const controller of this.activeInvokes) controller.abort();
    this.activeInvokes.clear();
    for (const controller of this.activeStreams.values()) controller.abort();
    this.activeStreams.clear();
    await this.handlers.onShutdown?.(reason);
    // ③ 关闭连接与监听
    for (const client of this.clients) client.ws.close(1001, "server shutting down");
    this.clients.clear();
    // WebSocketServer 句柄释放（否则 Server handle 残留阻止进程自然退出）
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    this.wss = null;
    await new Promise<void>((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
      // keep-alive/半开连接会阻止 close 回调（Server handle 残留阻止进程退出）
      this.httpServer.closeAllConnections?.();
    });
    this.state = "exited";
  }

  // ── HTTP invoke ──

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.state === "exited") {
      res.writeHead(503).end();
      return;
    }
    if (req.method !== "POST" || req.url !== "/invoke") {
      res.writeHead(404).end();
      return;
    }
    if (!this.checkAuth(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "invalid token" } }));
      return;
    }

    if (this.state === "listening" && this.clients.size === 0) this.refreshIdleTimer();

    let body: string;
    try {
      body = await readBody(req);
    } catch {
      if (!res.destroyed && !res.writableEnded) res.writeHead(400).end();
      return;
    }
    if (req.aborted || res.destroyed) return;
    let envelope: { requestId?: string; params?: unknown; options?: { retryable?: boolean } };
    try {
      envelope = JSON.parse(body);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const requestId = envelope.requestId ?? randomUUID();
    const retryable = envelope.options?.retryable ?? true;

    // 去重窗口：命中缓存直接返回
    const cached = this.dedup.get(requestId);
    if (cached && cached.expiresAt > Date.now()) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cached.response));
      return;
    }
    // 窗口过期：非 retryable 请求返回 CONFLICT（结果未知），不重新执行
    if (cached && !retryable) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, requestId, error: { code: "CONFLICT", message: "dedup window expired; result unknown" } }));
      return;
    }

    const controller = new AbortController();
    const onAbort = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.once("aborted", onAbort);
    res.once("close", onAbort);
    if (req.aborted || res.destroyed) controller.abort();
    this.activeInvokes.add(controller);

    let response: unknown;
    try {
      const data = await this.handlers.onInvoke?.(envelope.params, controller.signal);
      response = { ok: true, requestId, data: data ?? null };
    } catch (error) {
      response = { ok: false, requestId, error: { code: "INTERNAL", message: error instanceof Error ? error.message : String(error) } };
    } finally {
      this.activeInvokes.delete(controller);
      req.off("aborted", onAbort);
      res.off("close", onAbort);
    }
    if (controller.signal.aborted || res.destroyed || res.writableEnded) {
      return;
    }
    this.dedup.set(requestId, { response, expiresAt: Date.now() + DEDUP_WINDOW_MS, executed: true });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response));
  }

  private sweepDedup(): void {
    const now = Date.now();
    for (const [key, entry] of this.dedup) {
      if (entry.expiresAt <= now) this.dedup.delete(key);
    }
  }

  // ── WebSocket ──

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws" || url.searchParams.get("token") !== this.token) {
      ws.close(1008, "unauthorized");
      return;
    }
    if (this.state === "exiting" || this.state === "exited") {
      ws.close(1001, "server shutting down");
      return;
    }

    const client: ClientConnection = { ws, primary: this.clients.size === 0, missedHeartbeats: 0 };
    this.clients.add(client);
    this.clearIdleAndGraceTimers();
    if (this.state === "listening") this.state = "connected";

    ws.on("message", (raw: unknown) => this.handleWsMessage(client, String(raw)));
    ws.on("close", () => this.handleClientClose(client));
    ws.on("error", () => this.handleClientClose(client));
  }

  private handleWsMessage(client: ClientConnection, raw: string): void {
    let msg: { type?: string; channel?: string; requestId?: string; domain?: string; action?: string; params?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.type) {
      case "ping":
        client.missedHeartbeats = 0;
        client.ws.send(JSON.stringify({ type: "pong" }));
        return;
      case "pong":
        client.missedHeartbeats = 0;
        return;
      case "subscribe": {
        if (msg.channel) {
          let set = this.subscriptions.get(msg.channel);
          if (!set) {
            set = new Set();
            this.subscriptions.set(msg.channel, set);
          }
          set.add(client);
        }
        return;
      }
      case "unsubscribe": {
        if (msg.channel) this.subscriptions.get(msg.channel)?.delete(client);
        return;
      }
      case "stream": {
        if (!client.primary || !msg.domain || !msg.action) return;
        void this.handleWsStream(client, msg.requestId ?? randomUUID(), msg.domain, msg.action, msg.params);
        return;
      }
      case "abort": {
        if (msg.requestId) this.activeStreams.get(msg.requestId)?.abort();
        return;
      }
    }
  }

  private async handleWsStream(client: ClientConnection, requestId: string, domain: string, action: string, params: unknown): Promise<void> {
    const handler = this.handlers.onStream;
    if (!handler) {
      client.ws.send(JSON.stringify({ type: "error", requestId, streamId: requestId, error: { code: "NOT_FOUND", message: "no stream handler" } }));
      return;
    }
    const controller = new AbortController();
    this.activeStreams.set(requestId, controller);
    const send = (event: unknown) => {
      if (client.ws.readyState === WS_OPEN) client.ws.send(JSON.stringify(event));
    };
    send({ type: "start", requestId, streamId: requestId });
    try {
      for await (const chunk of handler({ requestId, domain, action, params }, controller.signal)) {
        if (controller.signal.aborted) break;
        send({ type: "data", requestId, streamId: requestId, payload: chunk });
      }
      if (!controller.signal.aborted) send({ type: "end", requestId, streamId: requestId });
    } catch (error) {
      if (!controller.signal.aborted) {
        send({ type: "error", requestId, streamId: requestId, error: { code: "INTERNAL", message: error instanceof Error ? error.message : String(error) } });
      }
    } finally {
      this.activeStreams.delete(requestId);
    }
  }

  private handleClientClose(client: ClientConnection): void {
    if (!this.clients.has(client)) return;
    this.clients.delete(client);
    for (const set of this.subscriptions.values()) set.delete(client);
    if (this.clients.size === 0 && this.state === "connected") {
      // 全断：进入 grace 宽限期，超时则退出
      this.state = "listening";
      this.graceTimer = setTimeout(() => void this.shutdown("grace period expired with no clients"), this.options.gracePeriodMs);
    }
  }

  // ── 心跳 ──

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        client.missedHeartbeats += 1;
        if (client.ws.readyState === WS_OPEN) {
          client.ws.send(JSON.stringify({ type: "ping" }));
        }
        if (client.missedHeartbeats > this.options.heartbeatMissLimit) {
          void this.shutdown("heartbeat lost");
          return;
        }
      }
    }, this.options.heartbeatIntervalMs);
  }

  // ── 广播 ──

  broadcastEvent(domain: string, action: string, payload: unknown): void {
    const channel = `${domain}:${action}`;
    const set = this.subscriptions.get(channel);
    if (!set) return;
    const event = JSON.stringify({ channel, payload, ts: Date.now() });
    for (const client of set) {
      if (client.ws.readyState === WS_OPEN) client.ws.send(event);
    }
  }

  // ── 生命周期 timer ──

  private armIdleTimer(): void {
    this.clearIdleAndGraceTimers();
    this.refreshIdleTimer();
    this.startHeartbeat();
  }

  private refreshIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.shutdown("idle timeout with no clients"), this.options.idleTimeoutMs);
  }

  private clearIdleAndGraceTimers(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
  }

  private clearTimers(): void {
    this.clearIdleAndGraceTimers();
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.dedupSweeper) { clearInterval(this.dedupSweeper); this.dedupSweeper = null; }
  }

  private checkAuth(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? "";
    return header === `Bearer ${this.token}`;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
