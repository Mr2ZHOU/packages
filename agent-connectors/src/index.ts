/**
 * Connector contracts — 外部服务连接器公共契约。
 *
 * 具体连接器（gmail / calendar / slack / feishu / notion / drive / rss / github 等）
 * 各自实现 Connector 接口；凭据通过 agent-secrets 注入，不进入本包。
 *
 * 本包附带 ConnectorRegistry（轮询/游标/事件分发）与 RSS / GitHub 连接器实现，
 * 见 ./registry.js 与 ./connectors/*.js。
 */

export type ConnectorKind =
  | "email"
  | "calendar"
  | "chat"
  | "docs"
  | "storage"
  | "crm"
  | "social"
  | "media"
  | "code";

export interface ConnectorAccount {
  readonly accountId: string;
  readonly displayName: string;
  /** OAuth scope 或权限摘要 */
  readonly scopes: string[];
  readonly connectedAt: string;
}

export interface SyncCursor {
  /** 增量同步游标（时间戳 / page token 等） */
  readonly cursor: string;
  readonly updatedAt: string;
}

export interface ConnectorItem {
  readonly itemId: string;
  /** 资源类型：message / event / file / post 等 */
  readonly kind: string;
  readonly title?: string;
  readonly payload: unknown;
  readonly occurredAt?: string;
}

export interface ConnectorFetchInput {
  readonly accountId: string;
  readonly cursor?: SyncCursor;
  readonly limit?: number;
  /** 资源过滤（由连接器定义） */
  readonly filter?: Record<string, unknown>;
}

export interface ConnectorFetchResult {
  readonly items: ConnectorItem[];
  readonly nextCursor?: SyncCursor;
  readonly hasMore: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// 能力声明与动作执行（agent-connectors-impl 修订）
// ─────────────────────────────────────────────────────────────────────────────

/** 连接器能力：fetch=增量拉取 / act=动作执行（副作用）/ webhook=webhook 注册 */
export type ConnectorCapability = "fetch" | "act" | "webhook";

/** 动作执行结果 */
export interface ConnectorActionResult {
  readonly ok: boolean;
  /** 动作产物 id：发出的邮件 id、创建的文档 id 等 */
  readonly outputItemId?: string;
  readonly error?: string;
  /** 429/5xx 等可安全重试标记（WorkflowEngine step 重试依据） */
  readonly retryable?: boolean;
}

/** 动作描述符：给宿主/LLM 的「我能做什么」清单（paramsSchema 为 JSON Schema） */
export interface ConnectorActionDescriptor {
  readonly action: string;
  readonly description: string;
  readonly paramsSchema?: unknown;
}

/** act 可选项 */
export interface ConnectorActOptions {
  /**
   * 幂等键：WorkflowEngine step 重试安全的前提。
   * 实现必须保证同 key 幂等（重复调用不产生第二次副作用）：
   * 服务端支持则用服务端幂等（如 Google requestId），否则本地记录已处理 key。
   */
  readonly idempotencyKey?: string;
}

/**
 * Connector — 外部服务统一接口。
 *
 * capabilities 声明能力面（宿主/工作流据此派发，不探测方法存在性）：
 * - "fetch"：实现 fetch，可被 registry 轮询
 * - "act"：实现 act / listActions，可被工作流 connector step 派发、可经
 *   connectorActionsToTools 暴露为 LLM 工具
 * - "webhook"：实现 registerWebhook（本地优先产品公网不可达，当前无实现者）
 *
 * action 为自由字符串（接口全连接器通用，无法枚举 gmail 的 send 与 notion 的
 * append）；类型安全由 listActions 的 paramsSchema 承担（与 ToolDefinition.
 * input_schema 同模式）。
 */
export interface Connector {
  readonly kind: ConnectorKind;
  readonly connectorId: string;
  /** 能力声明：必填（v1 契约修订新增） */
  readonly capabilities: readonly ConnectorCapability[];
  listAccounts(): Promise<ConnectorAccount[]>;
  /** 返回 OAuth 授权 URL；由宿主完成回调 */
  beginAuth(accountHint?: string): Promise<{ authUrl: string; state: string }>;
  completeAuth(state: string, callbackParams: Record<string, string>): Promise<ConnectorAccount>;
  fetch(input: ConnectorFetchInput): Promise<ConnectorFetchResult>;
  /** 动作执行（副作用）；仅 capabilities 含 "act" 时实现 */
  act?(
    accountId: string,
    action: string,
    params: Record<string, unknown>,
    opts?: ConnectorActOptions,
  ): Promise<ConnectorActionResult>;
  /** 动作描述符清单；仅 capabilities 含 "act" 时实现 */
  listActions?(accountId: string): Promise<ConnectorActionDescriptor[]>;
  /** 账户断开：撤销凭据引用、清理该账户游标与档案（registry 侧同步清理） */
  disconnect?(accountId: string): Promise<void>;
  /** 可选 webhook 注册；不支持的连接器返回 false */
  registerWebhook?(accountId: string, callbackUrl: string): Promise<boolean>;
}

// ─────────────────────────────────────────────────────────────────────────────
// 事件出口（registry 轮询 → 订阅者；2.12 WorkflowEngine connector-event 触发源）
// ─────────────────────────────────────────────────────────────────────────────

/** 轮询拉到的新 item 事件 */
export interface ConnectorEvent {
  readonly connectorId: string;
  readonly accountId: string;
  readonly item: ConnectorItem;
  /** UTC ISO */
  readonly occurredAt: string;
}

/** 错误类别：transient=网络/5xx（退避重试）/ auth=凭据失效（needsReauth） */
export type ConnectorErrorKind = "transient" | "auth";

export interface ConnectorError {
  readonly connectorId: string;
  readonly accountId: string;
  readonly kind: ConnectorErrorKind;
  readonly message: string;
}

/** 账户运行态（registry 维护） */
export type ConnectorAccountState = "idle" | "polling" | "backoff" | "needsReauth" | "stopped";

// ─────────────────────────────────────────────────────────────────────────────
// 调度注入位（默认内置 setInterval 轮询；2.12 SchedulerService 可接管）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * PollScheduler — 轮询调度注入位。
 * registry 的每个 (connectorId, accountId) 轮询经此注册；缺省实现为内置
 * setInterval。外部调度器（如 2.12 SchedulerService）注入后接管全部轮询。
 * 返回取消注册函数。
 */
export interface PollScheduler {
  register(
    connectorId: string,
    accountId: string,
    intervalMs: number,
    tick: () => Promise<void>,
  ): () => void;
}
