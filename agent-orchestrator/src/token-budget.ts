import type { OrchestratorRole } from "./role-contract.js";
import { estimateTokens } from "./token-counter.js";

const TOKEN_WARN_RATIO = 0.70;
const TOKEN_CRITICAL_RATIO = 0.90;

export interface TokenBudgetCheck {
  estimatedTokens: number;
  maxContextTokens: number;
  ratio: number;
  level: "ok" | "warn" | "critical";
  /** When level != ok, a recommended suffix to append to the system prompt. */
  systemSuffix?: string;
}

export function checkTokenBudget(
  systemPrompt: string,
  messagesText: string,
  role: OrchestratorRole,
  maxContextTokens: number,
): TokenBudgetCheck {
  const sysTokens = estimateTokens(systemPrompt);
  const msgTokens = estimateTokens(messagesText);
  // Rough overhead: tool definitions, team table, rules, skills, recent log
  const overheadTokens = estimateTokens(messagesText.length < 1000 ? " ".repeat(2000) : " ".repeat(4000));
  const estimated = sysTokens + msgTokens + overheadTokens;
  const ratio = estimated / Math.max(1, maxContextTokens);

  let level: TokenBudgetCheck["level"] = "ok";
  let systemSuffix: string | undefined;

  if (ratio >= TOKEN_CRITICAL_RATIO) {
    level = "critical";
    if (role.canDelegate) {
      systemSuffix = [
        "",
        "## 上下文预算告急 – 关键",
        "",
        "当前上下文 token 使用率已超过 " + (ratio * 100).toFixed(0) + "%，接近模型上限。",
        "**必须遵守以下降级规则：**",
        "- 禁止自行探查文件目录或读取大量文件。所有调研/搜索任务 **必须委派** 给子角色。",
        "- delegate / pipeline 会将重活儿放入隔离子 agent 的独立上下文，不占用你的配额。",
        "- 回复时仅输出决策摘要和关键结论，跳过冗长解释。",
        "- 如果已有委派历史记录，优先复用已有调研结果，不要重新委派。",
      ].join("\n");
    } else {
      systemSuffix = [
        "",
        "## 上下文预算告急 – 关键",
        "",
        "当前上下文 token 使用率已超过 " + (ratio * 100).toFixed(0) + "%，接近模型上限。",
        "**降级规则：**",
        "- 禁止自行探查文件目录或读取大量文件。",
        "- 如有可委派角色，将重活儿委派出去（子 agent 有独立上下文）。",
        "- 回复简洁直接，跳过冗长解释。",
      ].join("\n");
    }
  } else if (ratio >= TOKEN_WARN_RATIO) {
    level = "warn";
    if (role.canDelegate) {
      systemSuffix = [
        "",
        "## 上下文预算提醒",
        "",
        "当前上下文 token 使用率约 " + (ratio * 100).toFixed(0) + "%。",
        "**建议：** 复杂任务优先 delegate 给子角色，减少自身探查操作，保持回复简洁。",
      ].join("\n");
    }
  }

  return { estimatedTokens: estimated, maxContextTokens, ratio, level, systemSuffix };
}
