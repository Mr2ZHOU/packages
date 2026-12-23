/**
 * Security / policy contracts — 统一权限与安全执行公共契约。
 *
 * 原则：交互审批可以关闭，硬性安全策略不能关闭（hardGate）。
 *
 * 架构（agent-security-impl）：
 * - PolicyEngine 是唯一安全判定入口，门控卡点上移到调度层
 *   （anthropic canUseTool / openai dispatch / MCP toMcpTool），
 *   工具内部不再自持门控（旧 SandboxGate 系列已 deprecated）。
 * - 风险由引擎计算（assessedRisk）；调用方自报 risk 仅为 hint，
 *   不得作为 deny 判定依据。
 * - fail-closed：evaluate() 异常视为 hardGate deny；审计写入失败
 *   降级为日志，不中断工具执行。
 *
 * 各域默认姿态：
 * - command：危险模式命中 = hardGate deny；只读前缀降档 allow。
 * - file：工作区内读写 allow；区外读/写 prompt；无审批通道（fallback）时 deny；
 *   deniedPaths 命中 = hardGate deny。
 * - browser：origin + actionClass 走 context schema；写类操作 prompt。
 * - network：deny-by-default + 全局硬黑名单（云 metadata 永久拦截，
 *   scope.allowedHosts 白名单不得放行）。
 * - remote：context.remoteHost 存在时启用；command 规则 + 从严系数。
 * - approval：critical 恒 deny（硬性安全门）、high 恒 prompt、其余按 mode。
 */

export {
  ALL_APPROVAL_RISK_DOMAINS,
  RESEARCH_BROWSER_RISK_PROFILE,
  STANDARD_RISK_PROFILE,
  isReadonlyBrowserActions,
  isReadonlyBrowserEval,
  resolveApprovalGateDecision,
  type ApprovalGateInput,
  type ApprovalGateOutcome,
  type ApprovalPolicyMode,
  type ApprovalRiskDomain,
  type RiskAssessmentOutcome,
  type RiskClassificationProfile,
  type RiskClassificationRule,
  type RuntimeApprovalOverride,
} from "./risk-profile.js";

import type { ApprovalCorrelation } from "./approval.js";

export type PolicyDomain = "command" | "file" | "browser" | "network" | "remote" | "approval";

export type PolicyDecision = "allow" | "prompt" | "deny";

/** 引擎计算出的风险等级（assessedRisk）；调用方自报 risk 仅为 hint */
export type AssessedRisk = "none" | "low" | "medium" | "high" | "critical";

export interface PolicyRequest {
  readonly domain: PolicyDomain;
  /** 具体操作，如 "shell.exec" / "file.write" / "browser.navigate" */
  readonly action: string;
  /** 操作目标：命令行、路径、URL、远程主机等 */
  readonly target: string;
  /**
   * 调用方自报风险提示（hint）。
   * 仅作参考——引擎按域规则计算真实风险（PolicyResult.assessedRisk），
   * hardGate 判定只认引擎计算结果，不信任调用方自报值。
   */
  readonly risk?: "low" | "medium" | "high" | "critical";
  /** 请求来源角色（principal）：区分 agent 发起 vs 用户发起 */
  readonly role?: string;
  /** 会话内上下文（工作区根、远程环境 id、browser 富输入等） */
  readonly context?: Record<string, unknown>;
  /**
   * 审批 correlation（host-app-platform-impl，非 BREAKING 可选成员）：
   * 三轨统一关联面——引擎不消费，透传给审批桥（ApprovalUiBridge）做审计
   * 关联与弹窗路由；缺省由桥生成临时 id（operation+时间戳）。
   */
  readonly correlation?: ApprovalCorrelation;
}

export interface PolicyResult {
  readonly decision: PolicyDecision;
  /** deny/prompt 原因，透传给 UI 与审计 */
  readonly reason: string;
  /** 是否命中硬性策略（不可被关闭交互审批绕过） */
  readonly hardGate: boolean;
  /** 引擎计算出的风险等级（非调用方自报值） */
  readonly assessedRisk: AssessedRisk;
  /** 策略版本，用于审计回放 */
  readonly policyVersion: string;
  /** 审批域是否命中会话/Swarm 级放行记忆 */
  readonly fromMemory?: boolean;
}

export interface WorkspaceScope {
  /** 授权工作区根路径 */
  readonly roots: string[];
  /** 明确拒绝的路径（命中 = hardGate deny） */
  readonly deniedPaths: string[];
  /** 允许的网络域名；空数组表示全部拒绝（deny-by-default） */
  allowedHosts: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// network 域：接口定义（实现引用 agent-tools 的 url-guard）
// ─────────────────────────────────────────────────────────────────────────────

/** network 域检查模式：agent fetch 严格 / 用户导航宽松 */
export type NetworkCheckMode = "agent-fetch" | "user-navigate";

export interface NetworkCheckOptions {
  readonly mode: NetworkCheckMode;
  /** 当前 WorkspaceScope（allowedHosts 白名单层） */
  readonly scope?: WorkspaceScope;
}

export interface NetworkCheckResult {
  /** 硬门拒绝（云 metadata / 私网 SSRF 等，不可反转） */
  readonly hardDeny: boolean;
  readonly reason?: string;
}

/**
 * NetworkPolicyRule — network 域规则接口。
 * 参考实现引用 agent-tools/shared/url-guard 的 assertSafeUrl（agent-fetch）
 * 与 assertNavigableUrl（user-navigate）。云 metadata 地址永久硬门拦截，
 * scope.allowedHosts 白名单不得放行。
 */
export interface NetworkPolicyRule {
  check(url: string, opts: NetworkCheckOptions): Promise<NetworkCheckResult>;
}

// ─────────────────────────────────────────────────────────────────────────────
// browser 域：context schema（v1）
// ─────────────────────────────────────────────────────────────────────────────

/** browser 域 context schema 版本（演进时递增，实现按版本分派） */
export const BROWSER_CONTEXT_SCHEMA_VERSION = 1;

export type BrowserActionClass = "navigate" | "act" | "eval";

/**
 * browser 域 PolicyRequest.context 约定 schema（v1）。
 * 富输入（stepsPreview / highlightTargets）不再塞 target 字符串。
 */
export interface BrowserPolicyContext {
  readonly schemaVersion: typeof BROWSER_CONTEXT_SCHEMA_VERSION;
  /** 页面 origin（如 https://example.com；file: 归一为 file://local） */
  readonly origin: string;
  /** 操作类别 */
  readonly actionClasses: BrowserActionClass[];
  /** 计划步骤预览（审批 UI 展示） */
  readonly stepsPreview?: string[];
  /** 页面内编号预览目标 */
  readonly highlightTargets?: Array<{ selector: string; label: string }>;
  readonly tabId?: string;
  readonly url?: string;
  readonly title?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// approval 域：会话级放行记忆（可选注入）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 审批作用域四元组（Swarm 级作用域授权）。
 * 单 Agent 场景下 swarmId / workerId / workspaceRoot 缺省为空串，向后兼容旧 sessionId 隔离行为。
 */
export interface ApprovalScope {
  readonly sessionId?: string;
  readonly swarmId?: string;
  readonly workerId?: string;
  readonly workspaceRoot?: string;
}

/** 归一化工作区根路径，避免尾斜杠或路径分隔符差异造成作用域键漂移 */
export function normalizeApprovalWorkspaceRoot(workspaceRoot?: string): string {
  if (!workspaceRoot) return "";
  return workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

/** 生成 (sessionId, swarmId, workerId, workspaceRoot) 四元组缓存键 */
export function buildApprovalScopeKey(
  scope?: string | ApprovalScope,
  defaults?: ApprovalScope,
): string {
  const sessionId = typeof scope === "string"
    ? scope
    : (scope?.sessionId ?? defaults?.sessionId);
  const swarmId = typeof scope === "string"
    ? defaults?.swarmId
    : (scope?.swarmId ?? defaults?.swarmId);
  const workerId = typeof scope === "string"
    ? defaults?.workerId
    : (scope?.workerId ?? defaults?.workerId);
  const workspaceRoot = typeof scope === "string"
    ? defaults?.workspaceRoot
    : (scope?.workspaceRoot ?? defaults?.workspaceRoot);
  return JSON.stringify([
    sessionId ?? "",
    swarmId ?? "",
    workerId ?? "",
    normalizeApprovalWorkspaceRoot(workspaceRoot),
  ]);
}

/**
 * ApprovalMemory — approval 域可选注入的会话/Swarm 级放行记忆。
 * 「同类操作在同作用域已批过」→ prompt 决策转为 allow（审计标注 fromMemory）。
 * 引擎本身无状态；记忆是注入的策略状态，宿主决定是否启用。
 */
export interface ApprovalMemory {
  /** 查询同类操作是否已在对应作用域获批（第三参兼容 legacy sessionId 字符串或四元组 ApprovalScope） */
  lookup(operation: string, target: string, scope?: string | ApprovalScope): Promise<boolean>;
  /** 记录一次用户批准（第三参兼容 legacy sessionId 字符串或四元组 ApprovalScope） */
  record(operation: string, target: string, scope?: string | ApprovalScope): Promise<void>;
}

/** 进程内 ApprovalMemory 实现（按 (sessionId, swarmId, workerId, workspaceRoot) 四元组隔离，精确 operation+target 匹配） */
export class InMemoryApprovalMemory implements ApprovalMemory {
  private readonly approved = new Map<string, Set<string>>();
  private readonly defaultScope: ApprovalScope;

  constructor(defaultScope?: string | ApprovalScope) {
    this.defaultScope =
      typeof defaultScope === "string"
        ? { sessionId: defaultScope }
        : { ...(defaultScope ?? {}) };
  }

  private resolveKey(scope?: string | ApprovalScope): string {
    return buildApprovalScopeKey(scope, this.defaultScope);
  }

  async lookup(operation: string, target: string, scope?: string | ApprovalScope): Promise<boolean> {
    return this.approved.get(this.resolveKey(scope))?.has(JSON.stringify([operation, target])) ?? false;
  }

  async record(operation: string, target: string, scope?: string | ApprovalScope): Promise<void> {
    const key = this.resolveKey(scope);
    let set = this.approved.get(key);
    if (!set) {
      set = new Set();
      this.approved.set(key, set);
    }
    set.add(JSON.stringify([operation, target]));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PolicyEngine 契约
// ─────────────────────────────────────────────────────────────────────────────

/** 审计记录：完整决策链（request → result → resolution?） */
export interface PolicyAuditRecord {
  readonly request: PolicyRequest;
  readonly result: PolicyResult;
  /** prompt 决策经 ApprovalBridge 落地后回填（allow/deny） */
  readonly resolution?: "allow" | "deny";
  /** 命中会话级放行记忆（approval 域） */
  readonly fromMemory?: boolean;
  readonly at: string;
}

/** 审计脱敏注入点：target/命令行入审计前调用（2.4 接 redactSecrets） */
export type AuditRedactor = (text: string) => string;

/**
 * PolicyEngine — 所有域的统一判定入口。
 * 实现必须保证：
 * - hardGate=true 的 deny 不受任何交互模式影响；
 * - evaluate() 异常 → fail-closed（hardGate deny）；
 * - 每次 evaluate 产生一条审计记录（写入失败降级日志）。
 */
export interface PolicyEngine {
  evaluate(request: PolicyRequest, scope: WorkspaceScope): Promise<PolicyResult>;
  /** 注册/更新某域策略；返回新策略版本 */
  register(domain: PolicyDomain, rules: unknown): Promise<string>;
  /** prompt 决策经 ApprovalBridge 落地后回填结果（审计决策链闭环） */
  recordResolution(requestId: string, outcome: "allow" | "deny"): boolean;
  /** 审计：决策记录回放（含完整决策链） */
  audit(): AsyncIterable<PolicyAuditRecord>;
}

export * from "./approval.js";
