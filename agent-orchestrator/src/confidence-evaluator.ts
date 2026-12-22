/**
 * ConfidenceEvaluator -- assesses Agent confidence in completing a task.
 *
 * @deprecated 非安全职责（自主性/UX 策略），依赖 agent-memory（tasks 2.5）
 * 的历史成功率数据，待 2.5 落地后另行立项。本文件零消费者，下个清理窗口删除。
 */
import type { ConfidenceEvaluator as ConfidenceEvaluatorInterface, ConfidenceContext, ConfidenceAssessment, ConfidenceFactor, ConfidentAction } from "@zero/agent-types/src/hitl.js";
const W = { historicalSuccessRate: 0.3, toolCoverage: 0.2, complexity: -0.1, executionCount: 0.1, highRiskAction: -0.15 } as const;
export class ConfidenceEvaluator implements ConfidenceEvaluatorInterface {
  private readonly weights: typeof W;
  constructor(weights?: Partial<typeof W>) { this.weights = { ...W, ...weights }; }
  evaluate(context: ConfidenceContext): ConfidenceAssessment {
    const factors: ConfidenceFactor[] = []; let score = 0.5;
    if (context.historicalSuccessRate !== undefined) { const c = context.historicalSuccessRate * this.weights.historicalSuccessRate; score += c; factors.push({ name: "historicalSuccessRate", contribution: c, detail: "historical success rate" }); }
    const tc = this.assessToolCoverage(context.task, context.availableTools); { const c = tc * this.weights.toolCoverage; score += c; factors.push({ name: "toolCoverage", contribution: c, detail: "tool coverage" }); }
    const cx = context.complexity ?? 0.5; { const c = cx * this.weights.complexity; score += c; factors.push({ name: "complexity", contribution: c, detail: "task complexity" }); }
    const ec = context.historicalExecutionCount ?? 0; const cf = Math.min(ec / 10, 1); { const c = cf * this.weights.executionCount; score += c; factors.push({ name: "executionCount", contribution: c, detail: "execution count factor" }); }
    if (context.involvesHighRiskAction) { const c = this.weights.highRiskAction; score += c; factors.push({ name: "highRiskAction", contribution: c, detail: "high risk action penalty" }); }
    score = Math.max(0, Math.min(1, score)); const tier = this.scoreToTier(score); const recommendedAction = this.tierToAction(tier);
    return { score: Math.round(score * 1000) / 1000, tier, reasoning: this.buildReasoning(factors), recommendedAction, factors };
  }
  evaluateBatch(contexts: ConfidenceContext[]): ConfidenceAssessment[] { return contexts.map((ctx) => this.evaluate(ctx)); }
  private assessToolCoverage(task: string, availableTools: string[]): number {
    const map: Record<string, string[]> = { search: ["web_search", "browser_read"], research: ["web_search", "browser_read"], write: ["file_write"], publish: ["file_write"], analyze: ["web_search", "browser_read", "grep"], browse: ["browser_read", "browser_run_batch"], code: ["shell_exec", "file_write"], deploy: ["shell_exec"], image: ["browser_read"], translate: ["web_search"] };
    const needed = new Set<string>(); for (const [kw, tools] of Object.entries(map)) { if (task.toLowerCase().includes(kw)) { for (const t of tools) needed.add(t); } }
    if (needed.size === 0) return 1; const avail = new Set(availableTools); let covered = 0; for (const t of needed) { if (avail.has(t)) covered++; } return covered / needed.size;
  }
  private scoreToTier(score: number): ConfidenceAssessment["tier"] { if (score > 0.85) return "high"; if (score > 0.65) return "medium"; if (score > 0.45) return "low"; return "very-low"; }
  private tierToAction(tier: ConfidenceAssessment["tier"]): ConfidentAction { switch (tier) { case "high": return "execute"; case "medium": return "execute-notify"; case "low": return "confirm-plan"; case "very-low": return "request-guidance"; } }
  private buildReasoning(factors: ConfidenceFactor[]): string { return "factors: " + factors.length + "\n" + factors.map((f) => "- " + f.name + ": " + f.detail).join("\n"); }
}
