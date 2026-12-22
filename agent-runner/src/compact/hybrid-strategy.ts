import type { RunnerMessage, CompactParams, CompactStrategy, AnchorMark, CompactSegment } from "@zero/agent-types";
import { RoleAwareCompactStrategy, type RoleCompactConfig } from "./role-aware-strategy.js";
import { TaskAwareCompactStrategy, type TaskCompactConfig } from "./task-aware-strategy.js";

export class HybridCompactStrategy implements CompactStrategy {
  private readonly roleStrategy: RoleAwareCompactStrategy;
  private readonly taskStrategy: TaskAwareCompactStrategy;
  private role: string = "default";
  private taskType: string = "default";

  constructor(roleConfigs?: Record<string, RoleCompactConfig>, taskConfigs?: Record<string, TaskCompactConfig>) {
    this.roleStrategy = new RoleAwareCompactStrategy(roleConfigs);
    this.taskStrategy = new TaskAwareCompactStrategy(taskConfigs);
  }

  setRole(role: string): void {
    this.role = role;
    this.roleStrategy.setRole(role);
  }

  setTaskType(taskType: string): void {
    this.taskType = taskType;
    this.taskStrategy.setTaskType(taskType);
  }

  shouldCompact(messages: RunnerMessage[], tokenEstimate: number, params: CompactParams): boolean {
    const roleConfig = this.roleStrategy.getConfig(this.role);
    const taskConfig = this.taskStrategy.getConfig(this.taskType);
    const adjustedThreshold = params.threshold * Math.min(roleConfig.thresholdMultiplier, 1.0);
    return tokenEstimate > adjustedThreshold;
  }

  preserveAnchors(messages: RunnerMessage[], params: CompactParams): AnchorMark {
    const roleConfig = this.roleStrategy.getConfig(this.role);
    const taskConfig = this.taskStrategy.getConfig(this.taskType);
    const preserveRounds = Math.max(roleConfig.preserveRounds, taskConfig.preserveRounds);
    const adjustedParams: CompactParams = { ...params, workingWindow: preserveRounds };
    return this.roleStrategy.preserveAnchors(messages, adjustedParams);
  }

  planSegments(messages: RunnerMessage[], anchors: AnchorMark, params: CompactParams): CompactSegment[] {
    const roleConfig = this.roleStrategy.getConfig(this.role);
    const taskConfig = this.taskStrategy.getConfig(this.taskType);
    const segmentSize = Math.min(roleConfig.segmentSize, taskConfig.segmentSize);
    const adjustedParams: CompactParams = { ...params, segmentSize };
    return this.roleStrategy.planSegments(messages, anchors, adjustedParams);
  }

  buildSummaryPrompt(segment: CompactSegment, params: CompactParams): { system: string; user: string } {
    const rolePrompt = this.roleStrategy.buildSummaryPrompt(segment, params);
    const taskPrompt = this.taskStrategy.buildSummaryPrompt(segment, params);
    return {
      system: rolePrompt.system + "\n" + taskPrompt.system,
      user: segment.prevSegmentTail
        ? "## Previous segment tail\n" + segment.prevSegmentTail + "\n\n## Current segment\n" + segment.messages.map((m) => {
            const role = m.role === "assistant" ? "[assistant]" : "[user]";
            const content = typeof m.content === "string" ? m.content : "[multi-part]";
            return "<" + role + "> " + content;
          }).join("\n") + "\n\nGenerate a summary."
        : "## Current segment\n" + segment.messages.map((m) => {
            const role = m.role === "assistant" ? "[assistant]" : "[user]";
            const content = typeof m.content === "string" ? m.content : "[multi-part]";
            return "<" + role + "> " + content;
          }).join("\n") + "\n\nGenerate a summary.",
    };
  }
}
