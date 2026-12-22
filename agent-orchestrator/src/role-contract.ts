export interface OrchestratorRole {
  name: string;
  displayName: string;
  description: string;
  persona: string;
  tools: string[];
  skills: string[];
  rules: string[];
  canDelegate: boolean;
  canBeDelegated: boolean;
  canHandoff: string[];
  canAskUser: boolean;
  provider?: "anthropic" | "openai";
  maxRounds?: number;
  timeoutMs?: number;
}

export interface OrchestratorRule {
  name: string;
  description: string;
  alwaysApply: boolean;
  body: string;
}

export interface OrchestratorSkill {
  name: string;
  description: string;
  body: string;
  references: Array<{ path: string; summary: string }>;
}

export interface OrchestratorCommand {
  name: string;
  trigger: string;
  description: string;
  body: string;
}
