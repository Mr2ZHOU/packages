import type { RunnerMessage, CompactParams, CompactStrategy, AnchorMark, CompactSegment } from "@zero/agent-types";
import { DefaultCompactStrategy } from "./default-strategy.js";
import { defaultPreserveAnchors, defaultPlanSegments } from "./segment-planner.js";

export interface TaskCompactConfig {
  preserveRounds: number;
  summaryDetail: "high" | "medium" | "low";
  segmentSize: number;
  anchorTypes: string[];
}

const DEFAULT_TASK_CONFIGS: Record<string, TaskCompactConfig> = {
  research: { preserveRounds: 8, summaryDetail: "high", segmentSize: 3, anchorTypes: ["url", "search-query", "statistic"] },
  writing: { preserveRounds: 3, summaryDetail: "medium", segmentSize: 5, anchorTypes: ["draft", "outline", "revision"] },
  execution: { preserveRounds: 5, summaryDetail: "medium", segmentSize: 4, anchorTypes: ["command", "file-path", "result"] },
  analysis: { preserveRounds: 6, summaryDetail: "high", segmentSize: 3, anchorTypes: ["data-point", "conclusion", "comparison"] },
  review: { preserveRounds: 4, summaryDetail: "medium", segmentSize: 4, anchorTypes: ["issue", "suggestion", "approval"] },
};

const DEFAULT_CONFIG: TaskCompactConfig = {
  preserveRounds: 4,
  summaryDetail: "medium",
  segmentSize: 4,
  anchorTypes: [],
};

export class TaskAwareCompactStrategy extends DefaultCompactStrategy {
  private readonly taskConfigs: Record<string, TaskCompactConfig>;
  private taskType: string = "default";

  constructor(taskConfigs?: Record<string, TaskCompactConfig>) {
    super();
    this.taskConfigs = { ...DEFAULT_TASK_CONFIGS, ...taskConfigs };
  }

  setTaskType(taskType: string): void {
    this.taskType = taskType;
  }

  getConfig(taskType?: string): TaskCompactConfig {
    return this.taskConfigs[taskType ?? this.taskType] ?? DEFAULT_CONFIG;
  }

  override shouldCompact(messages: RunnerMessage[], tokenEstimate: number, params: CompactParams): boolean {
    const config = this.getConfig();
    const threshold = config.preserveRounds > 6 ? params.threshold * 0.8 : params.threshold;
    return tokenEstimate > threshold;
  }

  override preserveAnchors(messages: RunnerMessage[], params: CompactParams): AnchorMark {
    const config = this.getConfig();
    const adjustedParams: CompactParams = { ...params, workingWindow: config.preserveRounds };
    return defaultPreserveAnchors(messages, adjustedParams);
  }

  override planSegments(messages: RunnerMessage[], anchors: AnchorMark, params: CompactParams): CompactSegment[] {
    const config = this.getConfig();
    const adjustedParams: CompactParams = { ...params, segmentSize: config.segmentSize };
    return defaultPlanSegments(messages, anchors, adjustedParams);
  }

  override buildSummaryPrompt(segment: CompactSegment, params: CompactParams): { system: string; user: string } {
    const config = this.getConfig();
    const base = super.buildSummaryPrompt(segment, params);
    const anchorInstruction = config.anchorTypes.length > 0
      ? "Key info to preserve: " + config.anchorTypes.join(", ") + "."
      : "";
    return {
      system: base.system + "\n\n" + anchorInstruction + " Task type: " + this.taskType + ".",
      user: base.user,
    };
  }
}
