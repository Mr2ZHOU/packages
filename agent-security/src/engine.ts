/**
 * DefaultPolicyEngine — PolicyEngine 参考实现。
 *
 * 规则引擎：域 → 规则表匹配，风险由引擎计算（assessedRisk），
 * hardGate 判定只认引擎结果；fail-closed 包装；内存环形审计流。
 */

import {
  BROWSER_CONTEXT_SCHEMA_VERSION,
  resolveApprovalGateDecision,
  type ApprovalMemory,
  type ApprovalRiskDomain,
  type ApprovalScope,
  type AssessedRisk,
  type AuditRedactor,
  type NetworkCheckOptions,
  type NetworkCheckResult,
  type NetworkPolicyRule,
  type PolicyAuditRecord,
  type PolicyDecision,
  type PolicyDomain,
  type PolicyRequest,
  type PolicyResult,
  type RiskClassificationProfile,
  type RuntimeApprovalOverride,
  type WorkspaceScope,
} from "./index.js";

// ─────────────────────────────────────────────────────────────────────────────
// 规则表
// ─────────────────────────────────────────────────────────────────────────────

const RISK_ORDER: AssessedRisk[] = ["none", "low", "medium", "high", "critical"];

function maxRisk(a: AssessedRisk, b: AssessedRisk): AssessedRisk {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b;
}

/**
 * command 域危险模式表。
 * 吸收 orchestrator RiskClassifier DANGEROUS_PATTERNS + 补齐 PowerShell 系
 * （对齐 agent-tools-unix / agent-tools-windows 双平台）。
 */
const DANGEROUS_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  // Unix 系
  { name: "rm-rf-root", pattern: /rm\s+(-[a-z]*[rf][a-z]*\s+)+[\/~]/i },
  { name: "mkfs", pattern: /\bmkfs(\.\w+)?\b/i },
  { name: "dd-device", pattern: /\bdd\s+if=.*of=\/dev\//i },
  { name: "chmod-777-root", pattern: /chmod\s+-R\s+777\s+\//i },
  { name: "fork-bomb", pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;?\s*:/ },
  { name: "drop-table", pattern: /\bdrop\s+(table|database)\b/i },
  { name: "git-force-push", pattern: /git\s+push\s+(--force|-f)\b/i },
  { name: "npm-publish", pattern: /\bnpm\s+publish\b/i },
  { name: "curl-pipe-shell", pattern: /curl\s+[^|]*\|\s*(ba)?sh\b/i },
  { name: "wget-pipe-shell", pattern: /wget\s+[^|]*\|\s*(ba)?sh\b/i },
  // Windows / PowerShell 系
  { name: "format-drive", pattern: /format\s+[a-z]:/i },
  { name: "del-force", pattern: /del\s+\/[fsq]\s+/i },
  { name: "remove-item-recurse", pattern: /Remove-Item\s+.*-Recurse/i },
  { name: "clear-content", pattern: /Clear-Content\b/i },
  { name: "set-env", pattern: /Set-Item\s+.*Path.*ENV/i },
  { name: "reg-delete", pattern: /reg\s+(delete|add)\b/i },
  { name: "net-user", pattern: /net\s+user\b/i },
  { name: "diskpart", pattern: /\bdiskpart\b/i },
  { name: "rd-s-q", pattern: /\brd\s+\/s\s+\/q\b/i },
];

/** 只读前缀表（吸收 agent-tools shell-routing READ_PREFIX + RiskClassifier 只读规则） */
const READONLY_PREFIXES = [
  "ls", "dir", "cat", "type", "head", "tail", "less", "more", "nl", "od", "xxd", "strings",
  "echo", "pwd", "whoami", "date", "which", "where", "wc",
  "Get-ChildItem", "gci", "Get-Content", "gc", "Get-Item", "gi", "Select-String", "sls",
  "Get-Date", "Get-Location", "Get-Process", "Get-Service", "Get-Command", "Get-Help",
  "jq", "yq", "bat",
  "git status", "git log", "git diff", "git show", "git branch", "git remote",
  "npm list", "npm ls", "pnpm list", "yarn list",
  "test", "[",
];

/** command 域判定结果 */
interface CommandAssessment {
  risk: AssessedRisk;
  hardGate: boolean;
  reason: string;
}

function assessCommand(target: string): CommandAssessment {
  for (const { name, pattern } of DANGEROUS_PATTERNS) {
    if (pattern.test(target)) {
      return { risk: "critical", hardGate: true, reason: `dangerous command pattern: ${name}` };
    }
  }
  // 调度层卡点传入的 target 是 "command: <cmd>" 形式的结构化摘要，
  // 剥离字段前缀后取真实命令做只读判定。
  const stripped = target.replace(/^\s*(command|script|path|filePath|url|pattern|query|dirPath):\s*/i, "");
  const trimmed = stripped.trim();
  const isReadonly = READONLY_PREFIXES.some((p) => trimmed === p || trimmed.startsWith(p + " ") || trimmed.startsWith(p + "\t"));
  if (isReadonly) {
    return { risk: "low", hardGate: false, reason: "read-only command" };
  }
  return { risk: "medium", hardGate: false, reason: "non-read-only command requires approval" };
}

// ─────────────────────────────────────────────────────────────────────────────
// 路径工具（file 域）
// ─────────────────────────────────────────────────────────────────────────────

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

function isInsideRoot(filePath: string, root: string): boolean {
  const f = normalizePath(filePath);
  const r = normalizePath(root);
  return f === r || f.startsWith(r + "/");
}

// ─────────────────────────────────────────────────────────────────────────────
// DefaultPolicyEngine
// ─────────────────────────────────────────────────────────────────────────────

export interface DefaultPolicyEngineOptions {
  /** 审计环形缓冲容量（默认 1000） */
  auditCapacity?: number;
  /** 审计脱敏注入点（2.4 接 agent-secrets redactSecrets） */
  redact?: AuditRedactor;
  /** approval 域会话级放行记忆（可选注入） */
  approvalMemory?: ApprovalMemory;
  /** approval 域默认模式（吸收 DefaultApprovalPolicy 决策表） */
  approvalMode?: "always" | "risk-based" | "none";
  /** network 域规则实现（引用 agent-tools url-guard；未注入时 deny-by-default） */
  networkRule?: NetworkPolicyRule;
  /** 审计写入失败时的日志出口（默认 console.error） */
  onAuditError?: (err: unknown) => void;
  /** 可插拔产品级风险分级 Profile（Layer 2） */
  riskProfile?: RiskClassificationProfile;
  /** 运行时审批覆写读取器（Layer 3：全局默认 / 会话模式 / 按域关闭中高危判断） */
  getRuntimeApprovalOverride?: (request: PolicyRequest) => RuntimeApprovalOverride | null | undefined;
}

interface DomainRules {
  version: number;
  rules: unknown;
}

interface InnerEvaluation {
  result: PolicyResult;
  fromMemory: boolean;
}

const FAIL_CLOSED: PolicyResult = {
  decision: "deny",
  reason: "policy engine error",
  hardGate: true,
  assessedRisk: "critical",
  policyVersion: "0",
};

export class DefaultPolicyEngine {
  private readonly versions = new Map<PolicyDomain, DomainRules>();
  private versionCounter = 0;
  private readonly auditBuffer: PolicyAuditRecord[] = [];
  private readonly capacity: number;
  private readonly redact: AuditRedactor;
  private readonly approvalMemory?: ApprovalMemory;
  private readonly approvalMode: "always" | "risk-based" | "none";
  private readonly networkRule?: NetworkPolicyRule;
  private readonly onAuditError: (err: unknown) => void;
  protected readonly riskProfile?: RiskClassificationProfile;
  protected readonly getRuntimeApprovalOverride?: (request: PolicyRequest) => RuntimeApprovalOverride | null | undefined;
  /** requestId → 审计记录（recordResolution 回填用） */
  private readonly pendingResolution = new Map<string, PolicyAuditRecord>();

  constructor(options: DefaultPolicyEngineOptions = {}) {
    this.capacity = options.auditCapacity ?? 1000;
    this.redact = options.redact ?? ((t) => t);
    this.approvalMemory = options.approvalMemory;
    this.approvalMode = options.approvalMode ?? "risk-based";
    this.networkRule = options.networkRule;
    this.onAuditError = options.onAuditError ?? ((err) => console.error("[policy-audit]", err));
    this.riskProfile = options.riskProfile;
    this.getRuntimeApprovalOverride = options.getRuntimeApprovalOverride;
  }

  async evaluate(request: PolicyRequest, scope: WorkspaceScope): Promise<PolicyResult> {
    let result: PolicyResult;
    let fromMemory = false;
    try {
      const evaluated = await this.evaluateInner(request, scope);
      result = evaluated.result;
      fromMemory = evaluated.fromMemory;
    } catch (err) {
      // fail-closed：引擎异常视为 hardGate deny
      result = { ...FAIL_CLOSED, reason: `policy engine error: ${err instanceof Error ? err.message : String(err)}` };
    }
    this.pushAudit(request, result, fromMemory);
    return result;
  }

  async register(domain: PolicyDomain, rules: unknown): Promise<string> {
    const version = ++this.versionCounter;
    this.versions.set(domain, { version, rules });
    return String(version);
  }

  recordResolution(requestId: string, outcome: "allow" | "deny"): boolean {
    // requestId 约定：pushAudit 时为每条 prompt 记录生成 id 存入 pendingResolution
    const record = this.pendingResolution.get(requestId);
    if (!record) return false;
    this.pendingResolution.delete(requestId);
    const idx = this.auditBuffer.indexOf(record);
    if (idx >= 0) {
      // 原位替换保留环形缓冲顺序；audit() 消费方按内容（at + request）匹配
      this.auditBuffer[idx] = { ...record, resolution: outcome };
    }
    return true;
  }

  async *audit(): AsyncIterable<PolicyAuditRecord> {
    for (const record of this.auditBuffer) {
      yield record;
    }
  }

  // ── 内部：各域判定 ──

  private async evaluateInner(request: PolicyRequest, scope: WorkspaceScope): Promise<InnerEvaluation> {
    let base: PolicyResult;
    let fromMemory = false;
    switch (request.domain) {
      case "command":
        base = this.evaluateCommand(request);
        break;
      case "file":
        base = this.evaluateFile(request, scope);
        break;
      case "browser":
        base = this.evaluateBrowser(request);
        break;
      case "network":
        return { result: await this.evaluateNetwork(request, scope), fromMemory: false };
      case "remote":
        base = await this.evaluateRemote(request);
        break;
      case "approval": {
        const evaluated = await this.evaluateApproval(request);
        base = evaluated.result;
        fromMemory = evaluated.fromMemory;
        break;
      }
      default:
        return {
          result: this.result(request, "deny", `unknown policy domain: ${String((request as PolicyRequest).domain)}`, true, "critical"),
          fromMemory: false,
        };
    }

    // Layer 1 hard safety gates and explicit denies are NEVER bypassed by profiles or overrides.
    if (base.hardGate || base.decision === "deny" || base.assessedRisk === "critical") {
      return { result: base, fromMemory };
    }

    const override = this.getRuntimeApprovalOverride?.(request);
    const hasProfileOrOverride = Boolean(this.riskProfile || override);
    if (!hasProfileOrOverride) {
      return { result: base, fromMemory };
    }

    // Layer 2: optional pluggable RiskClassificationProfile rules.
    let risk: AssessedRisk = base.assessedRisk;
    let reason = base.reason;
    let riskDomain = this.inferRiskDomain(request);
    let ruleEscalated = false;
    if (this.riskProfile?.rules?.length) {
      for (const rule of this.riskProfile.rules) {
        if (!rule.match(request)) continue;
        const outcome = await rule.classify(request, scope);
        if (outcome) {
          risk = outcome.risk;
          reason = outcome.reason;
          riskDomain = outcome.riskDomain;
          ruleEscalated = outcome.risk === "medium" || outcome.risk === "high";
          break;
        }
      }
    }

    // Layer 3: ApprovalGatePolicy (respects disableRiskCheck, disabledRiskDomains, strict/auto_medium/auto_all).
    // Preserve explicit allow from base (e.g. approvalMode === "none" or approvalMemory hit) unless a profile rule escalated risk.
    if (base.decision === "allow" && !ruleEscalated) {
      return { result: this.result(request, "allow", reason, false, risk, base.fromMemory), fromMemory };
    }
    const gated = resolveApprovalGateDecision({
      risk,
      hardGate: false,
      riskDomain,
      reason,
      profile: this.riskProfile,
      override,
    });
    return {
      result: this.result(request, gated.decision, gated.reason, gated.hardGate, gated.assessedRisk, base.fromMemory),
      fromMemory,
    };
  }

  private inferRiskDomain(request: PolicyRequest): ApprovalRiskDomain | undefined {
    const ctxDomain = request.context && typeof request.context === "object"
      ? (request.context as { riskDomain?: unknown }).riskDomain
      : undefined;
    if (
      ctxDomain === "browser" || ctxDomain === "command" || ctxDomain === "file"
      || ctxDomain === "knowledge" || ctxDomain === "memory" || ctxDomain === "env"
    ) {
      return ctxDomain;
    }
    if (request.domain === "browser") return "browser";
    if (request.domain === "file") return "file";
    if (request.domain === "command") {
      if (request.action.startsWith("browser_")) return "browser";
      if (request.action.startsWith("knowledge_") || request.action === "legacy_doc_convert_to_vault") return "knowledge";
      if (request.action.startsWith("memory_")) return "memory";
      if (request.action === "env_set") return "env";
      if (request.action.startsWith("file_") || request.action === "make_directory") return "file";
      return "command";
    }
    return undefined;
  }

  private result(
    request: PolicyRequest,
    decision: PolicyDecision,
    reason: string,
    hardGate: boolean,
    risk: AssessedRisk,
    fromMemory?: boolean,
  ): PolicyResult {
    const version = this.versions.get(request.domain)?.version ?? 0;
    return fromMemory !== undefined
      ? { decision, reason, hardGate, assessedRisk: risk, policyVersion: String(version), fromMemory }
      : { decision, reason, hardGate, assessedRisk: risk, policyVersion: String(version) };
  }

  private evaluateCommand(request: PolicyRequest): PolicyResult {
    const a = assessCommand(request.target);
    if (a.hardGate) {
      return this.result(request, "deny", a.reason, true, a.risk);
    }
    if (a.risk === "low") {
      return this.result(request, "allow", a.reason, false, a.risk);
    }
    return this.result(request, "prompt", a.reason, false, a.risk);
  }

  private evaluateFile(request: PolicyRequest, scope: WorkspaceScope): PolicyResult {
    const filePath = request.target;
    // deniedPaths 命中 = hardGate deny
    for (const denied of scope.deniedPaths) {
      if (isInsideRoot(filePath, denied) || normalizePath(filePath) === normalizePath(denied)) {
        return this.result(request, "deny", `path is explicitly denied: ${this.redact(filePath)}`, true, "high");
      }
    }
    const inside = scope.roots.some((root) => isInsideRoot(filePath, root));
    if (inside) {
      return this.result(request, "allow", "path inside authorized workspace", false, "low");
    }
    // 区外：读/写都 prompt；fallback（无审批通道）由调用方按 decision=prompt + 无 Bridge 处理为 deny
    const isWrite = request.action.includes("write") || request.action.includes("edit") || request.action.includes("mkdir");
    return this.result(
      request,
      "prompt",
      isWrite ? "write outside authorized workspace requires approval" : "read outside authorized workspace requires approval",
      false,
      isWrite ? "high" : "medium",
    );
  }

  private evaluateBrowser(request: PolicyRequest): PolicyResult {
    const ctx = request.context as Partial<import("./index.js").BrowserPolicyContext> | undefined;
    if (!ctx || ctx.schemaVersion !== BROWSER_CONTEXT_SCHEMA_VERSION) {
      return this.result(request, "deny", `browser context schema mismatch (expected v${BROWSER_CONTEXT_SCHEMA_VERSION})`, true, "medium");
    }
    const classes = ctx.actionClasses ?? [];
    const isWrite = classes.includes("act") || classes.includes("eval");
    if (classes.length === 0) {
      return this.result(request, "deny", "browser request without action classes", true, "medium");
    }
    return this.result(
      request,
      isWrite ? "prompt" : "allow",
      isWrite ? `browser write operation on ${ctx.origin} requires approval` : `browser read on ${ctx.origin}`,
      false,
      isWrite ? "high" : "low",
    );
  }

  private async evaluateNetwork(request: PolicyRequest, scope: WorkspaceScope): Promise<PolicyResult> {
    // 全局硬黑名单：云 metadata 永久拦截（优先于 scope 白名单）
    const target = request.target;
    if (/metadata\.google\.internal/i.test(target) || /169\.254\.169\.254/.test(target)) {
      return this.result(request, "deny", "cloud metadata endpoint is permanently blocked", true, "critical");
    }
    if (this.networkRule) {
      const opts: NetworkCheckOptions = { mode: "agent-fetch", scope };
      const r: NetworkCheckResult = await this.networkRule.check(target, opts);
      if (r.hardDeny) {
        return this.result(request, "deny", r.reason ?? "blocked by network rule", true, "high");
      }
      return this.result(request, "allow", r.reason ?? "allowed by network rule", false, "low");
    }
    // deny-by-default：无规则实现时按 scope 白名单判定
    const allowed = scope.allowedHosts ?? [];
    if (allowed.length === 0) {
      return this.result(request, "deny", "network access denied by default (empty allowlist)", true, "medium");
    }
    let host: string;
    try {
      host = new URL(target).hostname.toLowerCase();
    } catch {
      return this.result(request, "deny", "invalid URL", true, "medium");
    }
    if (allowed.some((h) => host === h.toLowerCase() || host.endsWith("." + h.toLowerCase()))) {
      return this.result(request, "allow", `host ${host} in allowlist`, false, "low");
    }
    return this.result(request, "deny", `host ${host} not in allowlist`, false, "medium");
  }

  private async evaluateRemote(request: PolicyRequest): Promise<PolicyResult> {
    const host = request.context?.remoteHost;
    if (!host) {
      return this.result(request, "deny", "remote request without remoteHost context", true, "medium");
    }
    // 远程从严：command 规则 + 从严系数（medium 起步 prompt；high/critical hardGate deny）
    const a = assessCommand(request.target);
    if (a.risk === "critical" || a.risk === "high") {
      return this.result(request, "deny", `remote ${a.risk} operation hard-denied: ${a.reason}`, true, a.risk);
    }
    if (a.risk === "low") {
      return this.result(request, "prompt", "remote read-only operation requires confirmation", false, "medium");
    }
    return this.result(request, "prompt", `remote operation requires approval: ${a.reason}`, false, "high");
  }

  private extractApprovalScope(request: PolicyRequest): ApprovalScope | undefined {
    const ctx = request.context;
    const corr = request.correlation;
    const sessionId = typeof ctx?.sessionId === "string" ? ctx.sessionId : undefined;
    const swarmId = typeof ctx?.swarmId === "string"
      ? ctx.swarmId
      : (typeof corr?.swarmId === "string" ? corr.swarmId : undefined);
    const workerId = typeof ctx?.workerId === "string"
      ? ctx.workerId
      : (typeof corr?.workerId === "string" ? corr.workerId : undefined);
    const workspaceRoot = typeof ctx?.workspaceRoot === "string"
      ? ctx.workspaceRoot
      : (typeof corr?.worktreePath === "string" ? corr.worktreePath : undefined);
    if (
      sessionId === undefined
      && swarmId === undefined
      && workerId === undefined
      && workspaceRoot === undefined
    ) {
      return undefined;
    }
    return { sessionId, swarmId, workerId, workspaceRoot };
  }

  private async evaluateApproval(request: PolicyRequest): Promise<InnerEvaluation> {
    const risk = request.risk ?? "medium";
    // critical 恒 deny（硬性安全门，不受 mode 影响）
    if (risk === "critical") {
      return {
        result: this.result(request, "deny", "hard safety gate: critical operation", true, "critical", false),
        fromMemory: false,
      };
    }
    if (risk === "high") {
      return {
        result: this.result(request, "prompt", "high risk operation requires approval", false, "high", false),
        fromMemory: false,
      };
    }
    // 会话/Swarm 级放行记忆命中 → allow（fromMemory 标注，经局部返回值传递避免跨 async 竞态）
    if (this.approvalMemory) {
      const approvalScope = this.extractApprovalScope(request);
      const hit = await this.approvalMemory.lookup(request.action, request.target, approvalScope);
      if (hit) {
        return {
          result: this.result(
            request,
            "allow",
            "approved earlier in this session (approval memory)",
            false,
            risk === "low" ? "low" : "medium",
            true,
          ),
          fromMemory: true,
        };
      }
    }
    if (this.approvalMode === "none") {
      return {
        result: this.result(request, "allow", "approval mode none", false, risk === "low" ? "low" : "medium", false),
        fromMemory: false,
      };
    }
    if (this.approvalMode === "always") {
      return {
        result: this.result(request, "prompt", "approval mode always", false, risk === "low" ? "low" : "medium", false),
        fromMemory: false,
      };
    }
    // risk-based：low allow，其余 prompt
    return {
      result: risk === "low"
        ? this.result(request, "allow", "low risk operation (risk-based mode)", false, "low", false)
        : this.result(request, "prompt", "operation requires approval (risk-based mode)", false, "medium", false),
      fromMemory: false,
    };
  }

  // ── 内部：审计 ──

  private pushAudit(request: PolicyRequest, result: PolicyResult, fromMemory: boolean): void {
    try {
      const record: PolicyAuditRecord = {
        request: { ...request, target: this.redact(request.target) },
        result,
        at: new Date().toISOString(),
      };
      const requestId = `pol_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      (record as { requestId?: string }).requestId = requestId;
      if (fromMemory) {
        (record as { fromMemory?: boolean }).fromMemory = true;
      }
      this.auditBuffer.push(record);
      if (this.auditBuffer.length > this.capacity) {
        this.auditBuffer.shift();
      }
      if (result.decision === "prompt") {
        this.pendingResolution.set(requestId, record);
      }
    } catch (err) {
      // 审计失败降级日志，不杀任务
      try {
        this.onAuditError(err);
      } catch {
        /* ignore */
      }
    }
  }
}
