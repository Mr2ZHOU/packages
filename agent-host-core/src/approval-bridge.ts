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

/** pending 条目（decide 匹配用） */
interface PendingEntry {
  payload: ApprovalAskPayload;
  correlationId: string;
  resolve: (decision: "allow" | "deny") => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class ApprovalUiBridge implements ApprovalDecisionPort {
  private readonly pending = new Map<string, PendingEntry>();
  private nextTempId = 1;

  constructor(private readonly opts: ApprovalUiBridgeOptions = {}) {}

  /**
   * 审批请求（三轨统一入口）。挂起等待 UI 决策或超时 deny。
   * 桥实现方（2.13b）在 ask 内把请求转发到 renderer 弹窗；
   * 决策经 decide() 投递回来。
   */
  async ask(p: ApprovalAskPayload): Promise<"allow" | "deny"> {
    const correlationId = p.correlation?.id ?? `tmp-${Date.now()}-${this.nextTempId++}`;
    const correlation: BridgeCorrelation =
      p.correlation ?? { track: "tool", id: correlationId };

    void this.opts.audit?.emit({
      kind: "approval.requested",
      payload: { operation: p.operation, risk: p.risk, reason: p.reason, toolName: p.toolName },
      correlation: { track: correlation.track, id: correlation.id, ...(correlation.windowId ? { windowId: correlation.windowId } : {}) },
    });

    const decision = await new Promise<"allow" | "deny">((resolve) => {
      const timer = this.opts.timeoutMs === null ? undefined : setTimeout(() => {
        // 超时 fail-closed：清 pending + resolve deny
        this.pending.delete(correlationId);
        resolve("deny");
      }, this.opts.timeoutMs ?? 30_000);
      this.pending.set(correlationId, { payload: p, correlationId, resolve, timer });
    });

    void this.opts.audit?.emit({
      kind: "approval.decided",
      payload: { operation: p.operation, decision },
      correlation: { track: correlation.track, id: correlation.id, ...(correlation.windowId ? { windowId: correlation.windowId } : {}) },
    });

    return decision;
  }

  /** UI → 桥决策投递（按 correlation.id 匹配 pending；无匹配静默忽略） */
  decide(correlationId: string, decision: "allow" | "deny"): boolean {
    const entry = this.pending.get(correlationId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(correlationId);
    entry.resolve(decision);
    return true;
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
