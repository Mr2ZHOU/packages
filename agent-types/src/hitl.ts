/**
 * 人机协同（Human-in-the-Loop）类型定义。
 *
 * 三个子模块：
 * 1. ConfidenceEvaluator - 置信度评估：Agent 对自身能力的自我评估
 * 2. RiskClassifier - 风险分级：按操作类型自动分级，对应不同审批策略
 * 3. ProgressiveAutonomy - 渐进式自主：根据历史成功率逐步放权
 *
 * 设计要点：
 * - 置信度驱动介入：高置信度直接执行，低置信度请求人工指导
 * - 风险分级审批：不同风险等级对应不同审批策略（auto/notify/confirm/double-confirm）
 * - 渐进式自主：同类任务成功率高时逐步放权，减少用户干预
 * - 批量审批：pipeline 可一次性批准全部步骤
 *
 * 与现有 HITL 机制的关系：
 * - 现有 AskUserQuestion + ASK 模式 + canAskUser 是一刀切审批。
 * - 本模块增加置信度评估、风险分级和渐进式自主，让介入更精准。
 * - 不替换现有机制，而是在现有机制上增加智能层。
 *
 * 依赖关系：
 * - ConfidenceEvaluator 需要 MemoryManager（读取历史成功率）
 * - ProgressiveAutonomy 需要 MemoryManager（读取同类任务历史）
 */

// ─────────────────────────────────────────────────────────────────────────────
// 置信度评估
// ─────────────────────────────────────────────────────────────────────────────

/** 置信度等级（由分数映射） */
export type ConfidenceTier = "high" | "medium" | "low" | "very-low";

/** 置信度评估输入 */
export interface ConfidenceContext {
  /** 任务描述 */
  task: string;
  /** 任务类型 */
  taskType?: string;
  /** 执行角色 */
  role: string;
  /** 可用工具列表 */
  availableTools: string[];
  /** 历史成功率（从 episodic memory 读取，0-1） */
  historicalSuccessRate?: number;
  /** 同类任务历史执行次数 */
  historicalExecutionCount?: number;
  /** 任务复杂度（0-1，由 PlanEngine 评估） */
  complexity?: number;
  /** 是否涉及高风险操作 */
  involvesHighRiskAction?: boolean;
}

/** 置信度评估结果 */
export interface ConfidenceAssessment {
  /** 置信度分数（0-1） */
  score: number;
  /** 置信度等级 */
  tier: ConfidenceTier;
  /** 评估依据 */
  reasoning: string;
  /** 建议的行为 */
  recommendedAction: ConfidentAction;
  /** 各因子贡献明细 */
  factors: ConfidenceFactor[];
}

/** 单个评估因子 */
export interface ConfidenceFactor {
  /** 因子名称 */
  name: string;
  /** 因子贡献值（正/负） */
  contribution: number;
  /** 说明 */
  detail: string;
}

/** 置信度驱动的行为 */
export type ConfidentAction =
  | "execute"          // 直接执行，不打扰用户
  | "execute-notify"   // 执行但通知用户
  | "confirm-plan"     // 执行前展示计划，允许调整
  | "request-guidance"; // 暂停，请求用户指导

/**
 * 置信度评估器接口。
 *
 * 使用场景：
 * - CEO 在委派任务前评估置信度
 * - 子角色在执行高影响操作前自评估
 * - pipeline 在批量审批前评估整体置信度
 */
export interface ConfidenceEvaluator {
  /**
   * 评估置信度。
   *
   * @param context 评估输入
   * @returns 评估结果
   */
  evaluate(context: ConfidenceContext): ConfidenceAssessment;

  /**
   * 批量评估多个任务的置信度。
   *
   * @param contexts 评估输入列表
   * @returns 评估结果列表
   */
  evaluateBatch(contexts: ConfidenceContext[]): ConfidenceAssessment[];
}

// ─────────────────────────────────────────────────────────────────────────────
// 风险分级
// ─────────────────────────────────────────────────────────────────────────────

/** 风险等级 */
export type RiskLevel = "none" | "low" | "medium" | "high" | "critical";

/** 风险对应的审批策略 */
export type RiskApprovalAction =
  | "auto"               // 自动执行（none）
  | "execute-notify"     // 执行后通知（low）
  | "confirm"            // 确认后执行（medium）
  | "confirm-with-impact" // 确认 + 显示影响范围（high）
  | "double-confirm";    // 双重确认（critical）

/** 风险规则定义 */
export interface RiskRule {
  /** 规则名称 */
  name: string;
  /** 匹配的工具名模式 */
  toolPattern: string;
  /** 匹配的操作类型（如 shell_exec 的命令分类） */
  operationType?: string;
  /** 风险等级 */
  level: RiskLevel;
  /** 说明 */
  description: string;
}

/** 风险评估结果 */
export interface RiskAssessment {
  /** 风险等级 */
  level: RiskLevel;
  /** 审批策略 */
  action: RiskApprovalAction;
  /** 命中的规则 */
  matchedRule?: RiskRule;
  /** 影响范围描述（high/critical 时提供） */
  impactDescription?: string;
}

/**
 * 风险分级器接口。
 *
 * 默认风险规则：
 * - none：web_search, browser_read, vault_read, glob, grep, todo_write
 * - low：vault_write (新文件), workspace_read
 * - medium：shell_exec (read-only), vault_write (覆盖), browser_navigate
 * - high：shell_exec (process), browser_run_batch (写操作), wechat-publish
 * - critical：shell_exec (dangerous), freepublish/submit
 */
export interface RiskClassifier {
  /**
   * 评估操作风险。
   *
   * @param toolName 工具名
   * @param params 工具参数
   * @returns 风险评估结果
   */
  classify(toolName: string, params: Record<string, unknown>): RiskAssessment;

  /**
   * 注册自定义风险规则。
   */
  registerRule(rule: RiskRule): void;
}

// ─────────────────────────────────────────────────────────────────────────────
// 渐进式自主
// ─────────────────────────────────────────────────────────────────────────────

/** 自主等级（由低到高） */
export type AutonomyLevel =
  | "full-confirm"      // 全程确认（首次执行）
  | "key-point-confirm" // 关键点确认（第 2-3 次成功后）
  | "notify-only"       // 仅通知（3 次以上成功后）
  | "auto";             // 自动执行（高成功率 + 最近 3 次成功）

/** 自主等级评估输入 */
export interface AutonomyContext {
  /** 任务类型 */
  taskType: string;
  /** 执行角色 */
  role: string;
  /** 同类任务历史成功率（0-1） */
  historicalSuccessRate: number;
  /** 同类任务历史执行次数 */
  executionCount: number;
  /** 最近 N 次是否全部成功 */
  recentAllSuccess: boolean;
  /** 是否有用户修正记录 */
  hasUserCorrections: boolean;
}

/** 自主等级评估结果 */
export interface AutonomyDecision {
  /** 推荐的自主等级 */
  level: AutonomyLevel;
  /** 评估依据 */
  reasoning: string;
  /** 是否可以升级自主等级 */
  canUpgrade: boolean;
  /** 升级条件描述 */
  upgradeCondition?: string;
}

/**
 * 渐进式自主管理器接口。
 *
 * 放权规则：
 * - 首次执行：full-confirm
 * - 2-3 次成功：key-point-confirm
 * - 3 次以上成功 + 成功率 > 80%：notify-only
 * - 5 次以上成功 + 成功率 > 90% + 最近 3 次成功 + 无用户修正：auto
 *
 * 收回规则：
 * - 连续 2 次失败：降一级
 * - 用户修正：降一级
 * - 用户明确投诉：降到 full-confirm
 */
export interface ProgressiveAutonomy {
  /**
   * 评估当前自主等级。
   *
   * @param context 评估输入
   * @returns 自主等级决策
   */
  assess(context: AutonomyContext): AutonomyDecision;

  /**
   * 记录任务结果（用于更新自主等级）。
   *
   * @param taskType 任务类型
   * @param role 角色
   * @param success 是否成功
   * @param userCorrected 是否被用户修正
   */
  recordOutcome(taskType: string, role: string, success: boolean, userCorrected: boolean): Promise<void>;

  /**
   * 获取当前自主等级。
   *
   * @param taskType 任务类型
   * @param role 角色
   */
  getCurrentLevel(taskType: string, role: string): AutonomyLevel;
}

// ─────────────────────────────────────────────────────────────────────────────
// 批量审批
// ─────────────────────────────────────────────────────────────────────────────

/** 审批模式 */
export type ApprovalMode = "step" | "batch" | "none";

/** 批量审批请求 */
export interface BatchApprovalRequest {
  /** 审批模式 */
  mode: ApprovalMode;
  /** 步骤列表（batch 模式时一次性展示） */
  steps: Array<{
    index: number;
    role: string;
    task: string;
    riskLevel: RiskLevel;
  }>;
  /** 整体描述 */
  description: string;
  /** 整体风险等级（取最高） */
  overallRisk: RiskLevel;
}

/** 批量审批结果 */
export interface BatchApprovalResult {
  /** 是否批准 */
  approved: boolean;
  /** 批准的步骤索引列表（部分批准时） */
  approvedStepIndices?: number[];
  /** 用户备注 */
  userNote?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 统一 HITL 门控接口
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 统一人机协同门控。
 *
 * 组合 ConfidenceEvaluator + RiskClassifier + ProgressiveAutonomy，
 * 在工具执行前决定是否需要人工介入。
 *
 * 决策流程：
 * 1. RiskClassifier 评估操作风险等级
 * 2. ProgressiveAutonomy 评估当前自主等级
 * 3. ConfidenceEvaluator 评估任务置信度
 * 4. 综合三者决定最终行为（auto / notify / confirm / double-confirm / pause）
 */
export interface HitlGate {
  /**
   * 评估是否需要人工介入。
   *
   * @param toolName 工具名
   * @param params 工具参数
   * @param context 任务上下文
   * @returns HITL 决策
   */
  assess(
    toolName: string,
    params: Record<string, unknown>,
    context: HitlContext,
  ): Promise<HitlDecision>;
}

/** HITL 评估上下文 */
export interface HitlContext {
  /** 任务类型 */
  taskType?: string;
  /** 执行角色 */
  role: string;
  /** 可用工具 */
  availableTools: string[];
  /** 历史成功率 */
  historicalSuccessRate?: number;
  /** 历史执行次数 */
  executionCount?: number;
  /** 最近是否全成功 */
  recentAllSuccess?: boolean;
  /** 是否有用户修正 */
  hasUserCorrections?: boolean;
  /** 复杂度 */
  complexity?: number;
}

/** HITL 决策结果 */
export interface HitlDecision {
  /** 最终行为 */
  action: RiskApprovalAction | "request-guidance";
  /** 风险等级 */
  riskLevel: RiskLevel;
  /** 置信度分数 */
  confidenceScore: number;
  /** 自主等级 */
  autonomyLevel: AutonomyLevel;
  /** 决策依据 */
  reasoning: string;
  /** 影响范围描述（高风险时） */
  impactDescription?: string;
}
