/**
 * Transport runtime contracts — 连接层公共契约（仅接口，无实现）。
 *
 * 覆盖：IPC / HTTP / WebSocket 三种介质、心跳、重连、幂等、能力与版本协商。
 * 实现由宿主（Electron Main / Unix Proxy / Product Service）后续提案落地。
 */

export type TransportMedia = "ipc" | "http" | "websocket";

export interface TransportEndpoint {
  readonly media: TransportMedia;
  /** IPC channel name 或 URL */
  readonly address: string;
}

export interface HeartbeatPolicy {
  /** 心跳间隔 ms；0 表示禁用 */
  intervalMs: number;
  /** 连续无响应判定断线的次数 */
  missedBeforeDisconnect: number;
}

export interface ReconnectPolicy {
  /** 初始退避 ms */
  initialBackoffMs: number;
  /** 最大退避 ms */
  maxBackoffMs: number;
  /** 最大重试次数；0 表示无限 */
  maxAttempts: number;
  /**
   * 会话级代理模式：重试预算耗尽后进入终态失败（代理已退出，需重新启动），
   * 而不是无限退避。重试总时长必须 ≤ 服务端去重窗口 TTL（30s）。
   */
  sessionScoped?: boolean;
}

export interface CapabilitySet {
  /** 协议版本，如 "1.0" */
  protocolVersion: string;
  /** 支持的原语 */
  primitives: Array<"invoke" | "stream" | "subscribe">;
  /** 宿主声明的扩展能力名 */
  features: string[];
}

export interface ConnectionEvents {
  onConnected(): void;
  onDisconnected(reason: string): void;
  onCapabilityNegotiated(capabilities: CapabilitySet): void;
  /** 认证材料即将过期；宿主应刷新后重连 */
  onAuthRefreshRequired(): void;
}

/** 认证材料：Proxy 会话 token 或进程内信任 */
export type AuthMaterial =
  | { kind: "bearer"; token: string }
  | { kind: "none" };

/** 幂等标记：retryable=false 的请求在去重窗口过期后重放会被拒绝而非重新执行 */
export interface InvokeOptions {
  idempotencyKey?: string;
  retryable: boolean;
}

/**
 * 会话级代理生命周期参数。
 *
 * 代理 agent 由用户 SSH 登录后手动启动，监听 127.0.0.1（默认经 SSH 隧道访问，
 * 直连为高级选项），打印 address+token 后等待 Electron 连接：
 * - LISTENING 状态 idleTimeoutMs 内无任何连接 → 退出
 * - 所有客户端断开后 gracePeriodMs 内未重连 → 退出
 * - 心跳连续 heartbeatMissLimit 次无响应 → 优雅收尾（终止任务、落盘状态）后退出
 */
export interface ProxyAgentOptions {
  idleTimeoutMs: number;
  gracePeriodMs: number;
  heartbeatIntervalMs: number;
  heartbeatMissLimit: number;
  /** 默认 127.0.0.1（SSH 隧道）；0.0.0.0 直连为高级选项 */
  bindAddress: string;
  port?: number;
}

/** 代理会话状态机：listening → connected → exiting → exited */
export type ProxySessionState = "listening" | "connected" | "exiting" | "exited";

/**
 * TransportServer — 服务端对称契约（Unix Proxy agent 实现它）。
 *
 * HTTP 承载 invoke（Bearer token 认证 + 30s 去重窗口），
 * WS 承载 stream/subscribe 与双向协议心跳。
 * shutdown 前执行优雅收尾：通知客户端、终止运行中任务、落盘任务状态。
 */
export interface TransportServer {
  listen(endpoint: TransportEndpoint, options: ProxyAgentOptions): Promise<{ address: string; token: string }>;
  onInvoke(handler: (request: { requestId: string; domain: string; action: string; params: unknown; options?: InvokeOptions }) => Promise<unknown>): void;
  onStream(handler: (request: { requestId: string; domain: string; action: string; params: unknown }) => AsyncIterable<unknown>): void;
  broadcast(channel: string, event: unknown): void;
  shutdown(reason?: string): Promise<void>;
  readonly sessionState: ProxySessionState;
}

/**
 * ManagedTransportChannel — 在 transport-contract 三原语之上增加
 * 连接生命周期、心跳、重连与协商。实现方负责把底层介质适配到
 * transport-contract 的 TransportChannel。
 */
export interface ManagedTransportChannel {
  connect(endpoint: TransportEndpoint, events: Partial<ConnectionEvents>): Promise<CapabilitySet>;
  disconnect(reason?: string): Promise<void>;
  readonly isConnected: boolean;
  /** 心跳与重连策略（宿主可注入） */
  configure(policy: { heartbeat?: HeartbeatPolicy; reconnect?: ReconnectPolicy }): void;
  /** 断线期间排队的请求在重连后自动重放（幂等 requestId 保证不重复执行） */
  readonly pendingRequestCount: number;
}

export * from "./ws-channel.js";
export * from "./port-forward.js";
export * from "./pty-stream.js";
