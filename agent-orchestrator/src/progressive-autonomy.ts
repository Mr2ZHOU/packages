/**
 * ProgressiveAutonomy -- manages progressive delegation based on task history.
 *
 * @deprecated 非安全职责（自主性/UX 策略），依赖 agent-memory（tasks 2.5）
 * 的历史成功率数据，待 2.5 落地后另行立项。本文件零消费者，下个清理窗口删除。
 */
import type { ProgressiveAutonomy as ProgressiveAutonomyInterface, AutonomyContext, AutonomyDecision, AutonomyLevel } from "@zero/agent-types/src/hitl.js";
interface AutonomyRecord { taskType: string; role: string; currentLevel: AutonomyLevel; totalExecutions: number; successCount: number; consecutiveFailures: number; recentSuccesses: boolean[]; userCorrections: number; }
export class ProgressiveAutonomy implements ProgressiveAutonomyInterface {
  private records: Map<string, AutonomyRecord> = new Map();
  assess(context: AutonomyContext): AutonomyDecision {
    const key = context.taskType + "::" + context.role;
    const record = this.records.get(key) ?? this.createDefault(context);
    const level = this.determineLevel(record, context);
    return { level, reasoning: this.buildReasoning(record, level, context), canUpgrade: this.canUpgrade(record, level, context), upgradeCondition: this.canUpgrade(record, level, context) ? this.upgradeCondition(record, level) : undefined };
  }
  async recordOutcome(taskType: string, role: string, success: boolean, userCorrected: boolean): Promise<void> {
    const key = taskType + "::" + role;
    let record = this.records.get(key);
    if (!record) { record = { taskType, role, currentLevel: "full-confirm" as AutonomyLevel, totalExecutions: 0, successCount: 0, consecutiveFailures: 0, recentSuccesses: [], userCorrections: 0 }; }
    record.totalExecutions++; if (success) { record.successCount++; record.consecutiveFailures = 0; } else { record.consecutiveFailures++; }
    record.recentSuccesses.push(success); if (record.recentSuccesses.length > 5) record.recentSuccesses.shift();
    if (userCorrected) record.userCorrections++;
    if (record.consecutiveFailures >= 2 || userCorrected) record.currentLevel = this.demote(record.currentLevel);
    const sr = record.successCount / record.totalExecutions;
    if (record.totalExecutions >= 5 && sr > 0.9 && record.recentSuccesses.every((s) => s) && record.userCorrections === 0) record.currentLevel = "auto";
    else if (record.totalExecutions >= 3 && sr > 0.8) record.currentLevel = "notify-only";
    else if (record.totalExecutions >= 2 && sr > 0.5) record.currentLevel = "key-point-confirm";
    this.records.set(key, record);
  }
  getCurrentLevel(taskType: string, role: string): AutonomyLevel { return this.records.get(taskType + "::" + role)?.currentLevel ?? "full-confirm"; }
  private createDefault(context: AutonomyContext): AutonomyRecord { return { taskType: context.taskType, role: context.role, currentLevel: "full-confirm", totalExecutions: 0, successCount: 0, consecutiveFailures: 0, recentSuccesses: [], userCorrections: 0 }; }
  private determineLevel(record: AutonomyRecord, context: AutonomyContext): AutonomyLevel {
    if (context.executionCount > 0) { const sr = context.historicalSuccessRate; if (context.executionCount >= 5 && sr > 0.9 && context.recentAllSuccess && !context.hasUserCorrections) return "auto"; if (context.executionCount >= 3 && sr > 0.8) return "notify-only"; if (context.executionCount >= 2) return "key-point-confirm"; }
    return record.currentLevel;
  }
  private canUpgrade(record: AutonomyRecord, level: AutonomyLevel, context: AutonomyContext): boolean {
    const sr = record.totalExecutions > 0 ? record.successCount / record.totalExecutions : context.historicalSuccessRate;
    if (level === "full-confirm" && record.totalExecutions >= 2 && (sr ?? 0) > 0.5) return true;
    if (level === "key-point-confirm" && record.totalExecutions >= 3 && (sr ?? 0) > 0.8) return true;
    if (level === "notify-only" && record.totalExecutions >= 5 && (sr ?? 0) > 0.9) return true;
    return false;
  }
  private upgradeCondition(record: AutonomyRecord, level: AutonomyLevel): string { switch (level) { case "full-confirm": return "upgrade to key-point-confirm after 2 more successes"; case "key-point-confirm": return "upgrade to notify-only after 3 more successes (rate > 80%)"; case "notify-only": return "upgrade to auto after 5 more successes (rate > 90%)"; default: return "max level"; } }
  private buildReasoning(record: AutonomyRecord, level: AutonomyLevel, context: AutonomyContext): string {
    const sr = record.totalExecutions > 0 ? ((record.successCount / record.totalExecutions) * 100).toFixed(0) : (context.historicalSuccessRate * 100).toFixed(0);
    return "task: " + record.taskType + " / role: " + record.role + " | exec: " + record.totalExecutions + ", success: " + sr + "% | level: " + level;
  }
  private demote(current: AutonomyLevel): AutonomyLevel { switch (current) { case "auto": return "notify-only"; case "notify-only": return "key-point-confirm"; case "key-point-confirm": return "full-confirm"; case "full-confirm": return "full-confirm"; } }
}
