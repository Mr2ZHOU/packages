/**
 * ApprovalUiBridge 契约（host-app-platform-impl design D3）。
 *
 * 三轨审批统一注入面：一个桥实例注入三处——
 * - A 轨 runner policyBridge（tool 级，agent-types RunOptions.policyBridge）
 * - B 轨 host approvalDecider（task 级，agent-runtime DefaultAgentHostOptions）
 * - B' 轨 workflow policyBridge（workflow 级，zero WorkflowEngine options）
 *
 * 职责边界：
 * - 超时策略桥持有（超时缺省 deny，fail-closed）
 * - 审计 emit 收敛（approval.requested/decided 单点，经 ObservabilityStore 注入位）
 * - pending 决策投递面（decide() 供 UI → 桥）
 * - correlation 缺失时生成临时 id（operation+时间戳），审计不断链
 *
 * MUST NOT：「记住我的选择」语义不进桥——规则记忆归 PolicyEngine，
 * 桥只在引擎判定「需要问人」时被调，桥保持愚蠢。
 */

/** 审批 correlation（与 agent-runtime ApprovalCorrelation 同形；本包不依赖 runtime） */
import type { ApprovalCorrelation as BridgeCorrelation, ApprovalRequest as ApprovalAskPayload, ApprovalDecisionPort } from "@zero/agent-security";
export type { ApprovalCorrelation as BridgeCorrelation, ApprovalRequest as ApprovalAskPayload } from "@zero/agent-security";

/** 审计事件最小面（结构兼容 agent-observability 的 emit，避免本包依赖 obs） */
export interface BridgeAuditSink {
  emit(event: {
    kind: string;
    payload: unknown;
    correlation?: Record<string, string>;
  }): void | Promise<void>;
}

/** 依赖注入：超时/审计可省（缺省 30s 超时 + 无审计） */
export interface ApprovalUiBridgeOptions {
  /** 审批超时 ms；null 表示一直等待，缺省 30_000 */
  timeoutMs?: number | null;
  /** 审计 sink（ObservabilityStore）；注入后 approval.requested/decided 单点 emit */
  audit?: BridgeAuditSink;
}

/** 审批队列分组过滤条件 */
export interface ApprovalGroupFilter {
  readonly swarmId?: string;
  readonly workerId?: string;
  readonly risk?: string;
}

/** 挂起审批条目的只读快照（供 UI 聚合队列展示与路由） */
export interface PendingApprovalItem {
  readonly correlationId: string;
  readonly payload: ApprovalAskPayload;
  readonly correlation: BridgeCorrelation;
  readonly groupKey: string;
  readonly enqueuedAt: number;
}

/** 按 (swarmId, workerId, risk) 聚合的挂起审批分组 */
export interface ApprovalQueueGroup {
  readonly groupKey: string;
  readonly swarmId: string;
  readonly workerId: string;
  readonly risk: string;
  /** 仅 low/medium 分组允许一键批量放行；high/critical 强制逐条确认 */
  readonly batchAllowable: boolean;
  readonly items: readonly PendingApprovalItem[];
}

/** 构造 (swarmId, workerId, risk) 审批分组键 */
export function buildApprovalGroupKey(input: {
  swarmId?: string;
  workerId?: string;
  risk: string;
}): string {
  return JSON.stringify([input.swarmId ?? "", input.workerId ?? "", input.risk]);
}

/** 判断风险等级是否允许同组批量放行（仅 low / medium） */
export function isBatchAllowableRisk(risk: string): boolean {
  return risk === "low" || risk === "medium";
}

function toAuditCorrelation(correlation: BridgeCorrelation): Record<string, string> {
  return {
    track: correlation.track,
    id: correlation.id,
    ...(correlation.windowId ? { windowId: correlation.windowId } : {}),
    ...(correlation.swarmId ? { swarmId: correlation.swarmId } : {}),
    ...(correlation.workerId ? { workerId: correlation.workerId } : {}),
    ...(correlation.worktreePath ? { worktreePath: correlation.worktreePath } : {}),
  };
}

/** pending 条目（decide 匹配与分组排队用） */
interface PendingEntry {
  payload: ApprovalAskPayload;
  correlation: BridgeCorrelation;
  correlationId: string;
  groupKey: string;
  enqueuedAt: number;
  resolve: (decision: "allow" | "deny") => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class ApprovalUiBridge implements ApprovalDecisionPort {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly groupedQueue = new Map<string, string[]>();
  private nextTempId = 1;

  constructor(private readonly opts: ApprovalUiBridgeOptions = {}) {}

  private enqueuePending(entry: PendingEntry): void {
    // 若同一 correlationId 重复入队，先从旧分组摘除，避免脏索引
    if (this.pending.has(entry.correlationId)) {
      this.removePending(entry.correlationId);
    }
    this.pending.set(entry.correlationId, entry);
    let bucket = this.groupedQueue.get(entry.groupKey);
    if (!bucket) {
      bucket = [];
      this.groupedQueue.set(entry.groupKey, bucket);
    }
    bucket.push(entry.correlationId);
  }

  private removePending(correlationId: string): PendingEntry | undefined {
    const entry = this.pending.get(correlationId);
    if (!entry) return undefined;
    this.pending.delete(correlationId);
    const bucket = this.groupedQueue.get(entry.groupKey);
    if (bucket) {
      const idx = bucket.indexOf(correlationId);
      if (idx >= 0) bucket.splice(idx, 1);
      if (bucket.length === 0) this.groupedQueue.delete(entry.groupKey);
    }
    return entry;
  }

  private toPendingItem(entry: PendingEntry): PendingApprovalItem {
    return {
      correlationId: entry.correlationId,
      payload: entry.payload,
      correlation: entry.correlation,
      groupKey: entry.groupKey,
      enqueuedAt: entry.enqueuedAt,
    };
  }

  /**
   * 审批请求（三轨统一入口）。挂起等待 UI 决策或超时 deny。
   * 桥实现方（2.13b）在 ask 内把请求转发到 renderer 弹窗；
   * 决策经 decide() 或 decideGroup() 投递回来。
   */
  async ask(p: ApprovalAskPayload): Promise<"allow" | "deny"> {
    const correlationId = p.correlation?.id ?? `tmp-${Date.now()}-${this.nextTempId++}`;
    const correlation: BridgeCorrelation =
      p.correlation ?? { track: "tool", id: correlationId };
    const groupKey = buildApprovalGroupKey({
      swarmId: correlation.swarmId,
      workerId: correlation.workerId,
      risk: p.risk,
    });
    const auditCorrelation = toAuditCorrelation(correlation);

    void this.opts.audit?.emit({
      kind: "approval.requested",
      payload: { operation: p.operation, risk: p.risk, reason: p.reason, toolName: p.toolName },
      correlation: auditCorrelation,
    });

    const decision = await new Promise<"allow" | "deny">((resolve) => {
      const timer = this.opts.timeoutMs === null ? undefined : setTimeout(() => {
        // 超时 fail-closed：清 pending + 分组索引 + resolve deny
        this.removePending(correlationId);
        resolve("deny");
      }, this.opts.timeoutMs ?? 30_000);
      this.enqueuePending({
        payload: p,
        correlation,
        correlationId,
        groupKey,
        enqueuedAt: Date.now(),
        resolve,
        timer,
      });
    });

    void this.opts.audit?.emit({
      kind: "approval.decided",
      payload: { operation: p.operation, decision },
      correlation: auditCorrelation,
    });

    return decision;
  }

  /** UI → 桥决策投递（按 correlation.id 匹配 pending；无匹配静默忽略） */
  decide(correlationId: string, decision: "allow" | "deny"): boolean {
    const entry = this.removePending(correlationId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    entry.resolve(decision);
    return true;
  }

  /** 按 (swarmId, workerId, risk) 分组批量裁决；high/critical 禁止批量 allow（强制逐条确认） */
  decideGroup(
    group: { swarmId?: string; workerId?: string; risk: string },
    decision: "allow" | "deny",
  ): string[] {
    if (decision === "allow" && !isBatchAllowableRisk(group.risk)) {
      return [];
    }
    const groupKey = buildApprovalGroupKey(group);
    const ids = [...(this.groupedQueue.get(groupKey) ?? [])];
    const resolved: string[] = [];
    for (const id of ids) {
      if (this.decide(id, decision)) {
        resolved.push(id);
      }
    }
    return resolved;
  }

  /** 查询单个挂起审批条目 */
  getPending(correlationId: string): PendingApprovalItem | undefined {
    const entry = this.pending.get(correlationId);
    return entry ? this.toPendingItem(entry) : undefined;
  }

  /** 按 (swarmId, workerId, risk) 返回当前挂起审批分组（FIFO 顺序） */
  listPendingGroups(filter?: ApprovalGroupFilter): ApprovalQueueGroup[] {
    const groups: ApprovalQueueGroup[] = [];
    for (const [groupKey, ids] of this.groupedQueue.entries()) {
      const items: PendingApprovalItem[] = [];
      let swarmId = "";
      let workerId = "";
      let risk = "";
      for (const id of ids) {
        const entry = this.pending.get(id);
        if (!entry) continue;
        swarmId = entry.correlation.swarmId ?? "";
        workerId = entry.correlation.workerId ?? "";
        risk = entry.payload.risk;
        items.push(this.toPendingItem(entry));
      }
      if (items.length === 0) continue;
      if (filter?.swarmId !== undefined && swarmId !== filter.swarmId) continue;
      if (filter?.workerId !== undefined && workerId !== filter.workerId) continue;
      if (filter?.risk !== undefined && risk !== filter.risk) continue;
      groups.push({
        groupKey,
        swarmId,
        workerId,
        risk,
        batchAllowable: isBatchAllowableRisk(risk),
        items,
      });
    }
    return groups;
  }

  /** 查询指定 Swarm 下全部挂起审批分组 */
  listPendingForSwarm(swarmId: string): ApprovalQueueGroup[] {
    return this.listPendingGroups({ swarmId });
  }

  /** 拒绝指定 Swarm 下全部挂起审批（Swarm 取消/熔断兜底，fail-closed） */
  denySwarm(swarmId: string): string[] {
    const ids: string[] = [];
    for (const entry of [...this.pending.values()]) {
      if (entry.correlation.swarmId === swarmId) {
        if (this.decide(entry.correlationId, "deny")) {
          ids.push(entry.correlationId);
        }
      }
    }
    return ids;
  }

  /** 当前挂起数（调试/测试用） */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** 宿主退出兜底：全部挂起 deny（fail-closed） */
  denyAll(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve("deny");
    }
    this.pending.clear();
    this.groupedQueue.clear();
  }
}

/** A 轨适配：ApprovalUiBridge → agent-types RunOptions.policyBridge 形状 */
export function bridgeToPolicyBridge(
  bridge: ApprovalUiBridge,
): (p: {
  operation: string;
  risk: string;
  reason: string;
  toolName: string;
  input: Record<string, unknown>;
  correlation?: BridgeCorrelation;
}) => Promise<"allow" | "deny"> {
  return (p) => bridge.ask(p);
}

/** B 轨适配：ApprovalUiBridge → agent-runtime DefaultAgentHostOptions.approvalDecider 形状 */
export function bridgeToApprovalDecider(
  bridge: ApprovalUiBridge,
): (p: {
  operation: string;
  risk: string;
  description: string;
  correlation?: BridgeCorrelation;
}) => Promise<"allow" | "deny"> {
  return (p) => bridge.ask(p);
}
