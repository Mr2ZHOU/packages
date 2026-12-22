/**
 * Observability contracts — 统一事件与审计公共契约（仅接口，无实现）。
 *
 * 目标：能回答“谁在什么时候、用什么模型、调用了什么工具、谁批准了、
 * 花了多少 token、产物是什么”。现有 logger/metrics/trace 后续收敛到此。
 */

export type AgentEventKind =
  | "task.started"
  | "task.status"
  /** 检查点保存（agent-runtime RuntimeEvent 桥接；runtimeEventToAgentEvent 直映） */
  | "checkpoint.saved"
  | "model.request"
  | "model.response"
  | "tool.call"
  | "tool.result"
  | "approval.requested"
  | "approval.decided"
  | "compact.performed"
  | "transport.connected"
  | "transport.disconnected"
  | "artifact.created"
  | "security.decision"
  /** 内部日志事件（agent-tools 收敛：provider 加载/解析失败等 warn/error） */
  | "log.entry"
  /** SDK 调用飞行记录异常出口快照（agent-runner 收敛：give_up/catch_error/no_events/empty_output/fatal_timeout） */
  | "run.exit";

export interface AgentEvent {
  readonly eventId: string;
  readonly kind: AgentEventKind;
  /** UTC ISO 8601 时间戳（字典序即时间序） */
  readonly at: string;
  /** 关联主体：taskId / sessionId / requestId（实现可提列索引；其余键 JSON 存储） */
  readonly correlation: Record<string, string>;
  /** 事件负载（schema 约定见 README「payload 约定」） */
  readonly payload: unknown;
}

export interface EventQuery {
  readonly kinds?: AgentEventKind[];
  /**
   * 关联过滤：全部键值 AND 匹配（提列键 taskId/sessionId/requestId 与
   * 其余 JSON 键统一参与匹配）。
   */
  readonly correlation?: Record<string, string>;
  /** 起始时间（含边界，UTC ISO 比较） */
  readonly since?: string;
  /** 结束时间（含边界，UTC ISO 比较） */
  readonly until?: string;
  /** 返回条数上限（缺省 100） */
  readonly limit?: number;
}

/**
 * EventSink — 事件写入；EventQuery — 事件查询。
 * 实现必须支持：按关联 ID 检索、时间范围、脱敏（配合 agent-secrets）。
 */
export interface ObservabilityStore {
  emit(event: AgentEvent): Promise<void>;
  query(query: EventQuery): Promise<AgentEvent[]>;
  /** 导出审计报告（JSONL / 文件路径由实现定义） */
  export(query: EventQuery): Promise<string>;
}
