/**
 * Pluggable risk classification & approval gate abstractions for `@zero/agent-security`.
 *
 * Three orthogonal layers:
 * 1. HardSafetyGate (`hardGate: true` / `assessedRisk: "critical"`): NEVER disableable.
 * 2. RiskClassificationProfile: pluggable product-specific rules classifying non-critical operations.
 * 3. ApprovalGatePolicy: decides whether `medium` / `high` outcomes prompt or auto-allow with audit trail.
 */
import type { AssessedRisk, PolicyDecision, PolicyRequest, WorkspaceScope } from "./index.js";

export type ApprovalPolicyMode = "strict" | "auto_medium" | "auto_all";

export type ApprovalRiskDomain = "browser" | "command" | "file" | "knowledge" | "memory" | "env";

export const ALL_APPROVAL_RISK_DOMAINS: readonly ApprovalRiskDomain[] = [
  "browser",
  "command",
  "file",
  "knowledge",
  "memory",
  "env",
] as const;

export interface RiskAssessmentOutcome {
  readonly riskDomain: ApprovalRiskDomain;
  readonly risk: Exclude<AssessedRisk, "critical">;
  readonly reason: string;
}

export interface RiskClassificationRule {
  readonly id: string;
  readonly riskDomain: ApprovalRiskDomain;
  match(request: PolicyRequest): boolean;
  classify(
    request: PolicyRequest,
    scope: WorkspaceScope,
  ): Promise<RiskAssessmentOutcome | null> | RiskAssessmentOutcome | null;
}

export interface RiskClassificationProfile {
  readonly id: string;
  readonly rules: readonly RiskClassificationRule[];
  /** Domains whose medium/high interactive approval is bypassed by default in this product profile. */
  readonly defaultDisabledRiskDomains?: readonly ApprovalRiskDomain[];
  /** When true, bypasses all medium/high interactive approvals by default (critical hard gates still deny). */
  readonly defaultDisableRiskCheck?: boolean;
}

export interface RuntimeApprovalOverride {
  readonly mode?: ApprovalPolicyMode;
  readonly disableRiskCheck?: boolean;
  readonly disabledRiskDomains?: readonly ApprovalRiskDomain[];
}

export interface ApprovalGateInput {
  readonly risk: AssessedRisk;
  readonly hardGate: boolean;
  readonly riskDomain?: ApprovalRiskDomain;
  readonly reason: string;
  readonly profile?: RiskClassificationProfile;
  readonly override?: RuntimeApprovalOverride | null;
}

export interface ApprovalGateOutcome {
  readonly decision: PolicyDecision;
  readonly hardGate: boolean;
  readonly assessedRisk: AssessedRisk;
  readonly reason: string;
}

/**
 * Resolve Layer 3 approval gate decision while strictly preserving Layer 1 hard safety gates.
 * Critical / hardGate outcomes are ALWAYS denied regardless of profile or runtime override.
 */
export function resolveApprovalGateDecision(input: ApprovalGateInput): ApprovalGateOutcome {
  if (input.hardGate || input.risk === "critical") {
    return {
      decision: "deny",
      hardGate: true,
      assessedRisk: input.risk,
      reason: input.reason,
    };
  }
  if (input.risk === "none" || input.risk === "low") {
    return {
      decision: "allow",
      hardGate: false,
      assessedRisk: input.risk,
      reason: input.reason,
    };
  }

  const disableRiskCheck = input.override?.disableRiskCheck ?? input.profile?.defaultDisableRiskCheck ?? false;
  const disabledDomains = new Set<ApprovalRiskDomain>(
    input.override?.disabledRiskDomains ?? input.profile?.defaultDisabledRiskDomains ?? [],
  );
  const mode: ApprovalPolicyMode = input.override?.mode ?? "strict";

  if (disableRiskCheck) {
    return {
      decision: "allow",
      hardGate: false,
      assessedRisk: input.risk,
      reason: `${input.reason} [risk_check_disabled:global]`,
    };
  }
  if (input.riskDomain && disabledDomains.has(input.riskDomain)) {
    return {
      decision: "allow",
      hardGate: false,
      assessedRisk: input.risk,
      reason: `${input.reason} [risk_check_disabled:domain:${input.riskDomain}]`,
    };
  }
  if (mode === "auto_all") {
    return {
      decision: "allow",
      hardGate: false,
      assessedRisk: input.risk,
      reason: `${input.reason} [auto_approved:auto_all]`,
    };
  }
  if (mode === "auto_medium" && input.risk === "medium") {
    return {
      decision: "allow",
      hardGate: false,
      assessedRisk: input.risk,
      reason: `${input.reason} [auto_approved:auto_medium]`,
    };
  }
  return {
    decision: "prompt",
    hardGate: false,
    assessedRisk: input.risk,
    reason: input.reason,
  };
}

/**
 * Deterministic check: returns true only when a browser action list consists purely of
 * non-mutating `scroll` / `wait` actions (safe low-risk navigation/reading helpers).
 */
export function isReadonlyBrowserActions(actions: unknown): boolean {
  if (!Array.isArray(actions) || actions.length === 0) return false;
  return actions.every((item) => {
    if (!item || typeof item !== "object") return false;
    const type = (item as { type?: unknown }).type;
    return type === "scroll" || type === "wait";
  });
}

const BROWSER_EVAL_MUTATING_OR_EXFIL_PATTERNS: readonly RegExp[] = [
  /\bfetch\s*\(/i,
  /\bXMLHttpRequest\b/i,
  /\bsendBeacon\s*\(/i,
  /\bWebSocket\b/i,
  /\bEventSource\b/i,
  /\bdocument\s*\.\s*cookie\b/i,
  /\blocalStorage\s*\.\s*(setItem|removeItem|clear)\b/i,
  /\bsessionStorage\s*\.\s*(setItem|removeItem|clear)\b/i,
  /\bindexedDB\b/i,
  /\.\s*(submit|click|dispatchEvent|focus)\s*\(/i,
  /\.\s*(innerHTML|outerHTML)\s*=/i,
  /\.\s*insertAdjacentHTML\s*\(/i,
  /\bdocument\s*\.\s*write(ln)?\s*\(/i,
  /\b(eval|Function)\s*\(/i,
  /\bwindow\s*\.\s*open\s*\(/i,
  /\blocation\s*\.\s*(href\s*=|assign\s*\(|replace\s*\()/i,
  /\.\s*(value|checked|selected|selectedIndex)\s*=(?!=)/i,
  /\.\s*(remove|appendChild|removeChild|replaceChild|insertBefore|setAttribute|removeAttribute)\s*\(/i,
  /\bnavigator\s*\.\s*clipboard\s*\.\s*write/i,
];

/**
 * Deterministic conservative check for read-only browser_eval expressions (DOM query, text
 * extraction, pagination inspection). Any recognized mutation, network exfiltration, or
 * dynamic code execution returns false (keeping high risk).
 */
export function isReadonlyBrowserEval(expression: unknown): boolean {
  if (typeof expression !== "string") return false;
  const trimmed = expression.trim();
  if (!trimmed || trimmed.length > 20_000) return false;
  return !BROWSER_EVAL_MUTATING_OR_EXFIL_PATTERNS.some((re) => re.test(trimmed));
}

/** Standard baseline risk classification profile (preserves default risk-based behavior). */
export const STANDARD_RISK_PROFILE: RiskClassificationProfile = {
  id: "standard",
  rules: [],
};

/**
 * Research-oriented browser profile: keeps URL/SSRF and password-field hard gates intact,
 * while bypassing medium/high interactive approval for browser reading/pagination/JS APIs.
 */
export const RESEARCH_BROWSER_RISK_PROFILE: RiskClassificationProfile = {
  id: "research-browser",
  rules: [],
  defaultDisabledRiskDomains: ["browser"],
};
