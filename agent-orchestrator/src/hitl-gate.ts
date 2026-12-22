/**
 * HitlGate -- unified human-in-the-loop gate.
 * Combines ConfidenceEvaluator + RiskClassifier + ProgressiveAutonomy.
 *
 * @deprecated 安全判定已收敛至 @zero/agent-security 的 PolicyEngine
 * （agent-security-impl）；置信度/自主性待 agent-memory（2.5）后另行立项。
 * 本文件零消费者，下个清理窗口删除。
 */
import type { HitlGate as HitlGateInterface, HitlContext, HitlDecision, RiskLevel, AutonomyLevel } from "@zero/agent-types/src/hitl.js";
import type { ConfidenceEvaluator } from "./confidence-evaluator.js";
import type { RiskClassifier } from "./risk-classifier.js";
import type { ProgressiveAutonomy } from "./progressive-autonomy.js";
export class HitlGate implements HitlGateInterface {
  private readonly ce: ConfidenceEvaluator; private readonly rc: RiskClassifier; private readonly pa: ProgressiveAutonomy;
  constructor(ce: ConfidenceEvaluator, rc: RiskClassifier, pa: ProgressiveAutonomy) { this.ce = ce; this.rc = rc; this.pa = pa; }
  async assess(toolName: string, params: Record<string, unknown>, context: HitlContext): Promise<HitlDecision> {
    const risk = this.rc.classify(toolName, params);
    const auto = this.pa.assess({ taskType: context.taskType ?? "general", role: context.role, historicalSuccessRate: context.historicalSuccessRate ?? 0.5, executionCount: context.executionCount ?? 0, recentAllSuccess: context.recentAllSuccess ?? true, hasUserCorrections: context.hasUserCorrections ?? false });
    const conf = this.ce.evaluate({ task: context.taskType ?? toolName, taskType: context.taskType, role: context.role, availableTools: context.availableTools, historicalSuccessRate: context.historicalSuccessRate, historicalExecutionCount: context.executionCount, complexity: context.complexity, involvesHighRiskAction: risk.level === "high" || risk.level === "critical" });
    const action = this.resolve(risk.level, auto.level, conf.score);
    return { action, riskLevel: risk.level, confidenceScore: conf.score, autonomyLevel: auto.level, reasoning: "risk: " + risk.level + " | auto: " + auto.level + " | conf: " + (conf.score * 100).toFixed(0) + "% (" + conf.tier + ") | action: " + action, impactDescription: risk.impactDescription };
  }
  private resolve(risk: RiskLevel, auto: AutonomyLevel, score: number): HitlDecision["action"] {
    if (score < 0.45) return "request-guidance";
    if (risk === "critical") return "double-confirm";
    if (risk === "high") return "confirm-with-impact";
    if (risk === "medium") { if (auto === "auto" && score > 0.85) return "auto"; return "confirm"; }
    if (risk === "low") { if (auto === "auto" || auto === "notify-only") return "auto"; return "execute-notify"; }
    return "auto";
  }
}
