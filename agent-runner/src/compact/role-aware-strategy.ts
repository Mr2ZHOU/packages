import type { RunnerMessage, CompactParams, CompactStrategy, AnchorMark, CompactSegment } from "@zero/agent-types";
import { DefaultCompactStrategy } from "./default-strategy.js";
import { defaultPreserveAnchors, defaultPlanSegments } from "./segment-planner.js";

export interface RoleCompactConfig {
  preserveRounds: number;
  summaryDetail: "high" | "medium" | "low";
  segmentSize: number;
  thresholdMultiplier: number;
}

const DEFAULT_ROLE_CONFIGS: Record<string, RoleCompactConfig> = {
  ceo: { preserveRounds: 6, summaryDetail: "high", segmentSize: 3, thresholdMultiplier: 1.2 },
  "market-researcher": { preserveRounds: 4, summaryDetail: "medium", segmentSize: 4, thresholdMultiplier: 1.0 },
  "gossip-writer": { preserveRounds: 3, summaryDetail: "low", segmentSize: 5, thresholdMultiplier: 0.8 },
  "industry-analyst-writer": { preserveRounds: 5, summaryDetail: "high", segmentSize: 3, thresholdMultiplier: 1.1 },
  "demand-miner": { preserveRounds: 4, summaryDetail: "medium", segmentSize: 4, thresholdMultiplier: 1.0 },
};

const DEFAULT_CONFIG: RoleCompactConfig = {
  preserveRounds: 4,
  summaryDetail: "medium",
  segmentSize: 4,
  thresholdMultiplier: 1.0,
};

export class RoleAwareCompactStrategy extends DefaultCompactStrategy {
  private readonly roleConfigs: Record<string, RoleCompactConfig>;
  private role: string = "default";

  constructor(roleConfigs?: Record<string, RoleCompactConfig>) {
    super();
    this.roleConfigs = { ...DEFAULT_ROLE_CONFIGS, ...roleConfigs };
  }

  setRole(role: string): void {
    this.role = role;
  }

  getConfig(role?: string): RoleCompactConfig {
    return this.roleConfigs[role ?? this.role] ?? DEFAULT_CONFIG;
  }

  override shouldCompact(messages: RunnerMessage[], tokenEstimate: number, params: CompactParams): boolean {
    const config = this.getConfig();
    const adjustedThreshold = params.threshold * config.thresholdMultiplier;
    return tokenEstimate > adjustedThreshold;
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
    const detailInstruction = this.buildDetailInstruction(config.summaryDetail, this.role);
    return {
      system: base.system + "\n\n" + detailInstruction,
      user: base.user,
    };
  }

  private buildDetailInstruction(detail: "high" | "medium" | "low", role: string): string {
    const roleContext = "Role: " + role + ".";
    switch (detail) {
      case "high":
        return roleContext + " Keep detailed context including intermediate reasoning, tool inputs/outputs, and decision rationale.";
      case "medium":
        return roleContext + " Keep key decisions and outcomes. Omit intermediate trial-and-error steps.";
      case "low":
        return roleContext + " Keep only final decisions and results. Aggressively discard intermediate steps.";
    }
  }
}
