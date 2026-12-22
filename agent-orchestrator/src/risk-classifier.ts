/**
 * RiskClassifier -- classifies operation risk level and returns approval strategy.
 *
 * @deprecated 安全判定已收敛至 @zero/agent-security 的 PolicyEngine
 * （agent-security-impl：command 域危险模式表 + 只读前缀表）。
 * 本文件零消费者，下个清理窗口删除。
 */
import type { RiskClassifier as RiskClassifierInterface, RiskRule, RiskAssessment, RiskLevel, RiskApprovalAction } from "@zero/agent-types/src/hitl.js";
const DANGEROUS_PATTERNS = [/rm\s+-rf?\s+[\/~]/i, /format\s+[a-z]:/i, /del\s+\/[fsq]\s+/i, /\bdrop\s+table\b/i, /git\s+push\s+--force/i, /npm\s+publish/i, /Set-Item\s+.*Path.*ENV/i, /Remove-Item\s+-Recurse/i, /Clear-Content/i, /net\s+user/i, /reg\s+(delete|add)/i];
const READONLY_SHELL_PATTERNS = [/^(ls|dir|cat|type|echo|pwd|Get-|git\s+status|git\s+log|git\s+diff|npm\s+list|pnpm\s+list)/i, /^test\s+/i, /^\s*#/];
const DEFAULT_RULES: RiskRule[] = [
  { name: "web-search", toolPattern: "web_search", level: "none", description: "web search, read-only" }, { name: "browser-read", toolPattern: "browser_read", level: "none", description: "browser read, read-only" }, { name: "glob", toolPattern: "glob", level: "none", description: "file search, read-only" }, { name: "grep", toolPattern: "grep", level: "none", description: "content search, read-only" }, { name: "todo-write", toolPattern: "todo_write", level: "none", description: "task management, internal" }, { name: "inspect-agents", toolPattern: "inspect_agents", level: "none", description: "role query, read-only" }, { name: "ask-agent", toolPattern: "ask_agent", level: "none", description: "role consultation, read-only" },
  { name: "vault-update-fm", toolPattern: "vault_update_frontmatter", level: "low", description: "update vault frontmatter" },
  { name: "browser-tabs", toolPattern: "browser_tabs", level: "medium", description: "browser tab management" }, { name: "shell-exec-read", toolPattern: "shell_exec", level: "medium", description: "shell exec (read-only)" }, { name: "github-search", toolPattern: "github_search", level: "medium", description: "GitHub search" },
  { name: "shell-exec-process", toolPattern: "shell_exec", level: "high", description: "shell exec (process)" }, { name: "browser-run-batch", toolPattern: "browser_run_batch", level: "high", description: "browser batch ops (write)" }, { name: "wechat-publish", toolPattern: "wechat_publish", level: "high", description: "wechat publish" }, { name: "ide-open-file", toolPattern: "ide_open_file", level: "high", description: "IDE file open" }, { name: "ide-reveal", toolPattern: "ide_reveal", level: "high", description: "IDE file highlight" },
  { name: "shell-exec-dangerous", toolPattern: "shell_exec", level: "critical", description: "shell exec (dangerous)" },
];
export class RiskClassifier implements RiskClassifierInterface {
  private rules: RiskRule[];
  constructor(rules?: RiskRule[]) { this.rules = rules ?? [...DEFAULT_RULES]; }
  classify(toolName: string, params: Record<string, unknown>): RiskAssessment {
    const matched = this.rules.filter((r) => {
      if (r.toolPattern === toolName) return true;
      if (toolName === "shell_exec" && r.toolPattern === "shell_exec") { if (r.level === "critical" && this.isDangerous(params)) return true; if (r.level === "high" && !this.isReadOnly(params)) return true; if (r.level === "medium" && this.isReadOnly(params)) return true; return false; }
      if (toolName === "vault_write" && r.toolPattern === "vault_write") { if (r.level === "medium" && this.isOverwrite(params)) return true; if (r.level === "low" && !this.isOverwrite(params)) return true; return false; }
      return false;
    });
    const order: RiskLevel[] = ["none", "low", "medium", "high", "critical"];
    let highest: RiskAssessment = { level: "none", action: "auto" };
    for (const rule of matched) { const ri = order.indexOf(rule.level); const ci = order.indexOf(highest.level); if (ri > ci) { highest = { level: rule.level, action: this.levelToAction(rule.level), matchedRule: rule, impactDescription: rule.level === "high" || rule.level === "critical" ? this.buildImpact(toolName, params, rule) : undefined }; } }
    return highest;
  }
  registerRule(rule: RiskRule): void { this.rules = this.rules.filter((r) => r.name !== rule.name); this.rules.push(rule); }
  private levelToAction(level: RiskLevel): RiskApprovalAction { switch (level) { case "none": return "auto"; case "low": return "execute-notify"; case "medium": return "confirm"; case "high": return "confirm-with-impact"; case "critical": return "double-confirm"; } }
  private isDangerous(params: Record<string, unknown>): boolean { return DANGEROUS_PATTERNS.some((p) => p.test(String(params.command ?? ""))); }
  private isReadOnly(params: Record<string, unknown>): boolean { return READONLY_SHELL_PATTERNS.some((p) => p.test(String(params.command ?? ""))); }
  private isOverwrite(params: Record<string, unknown>): boolean { return params.__overwrite === true || params._overwrite === true; }
  private buildImpact(toolName: string, params: Record<string, unknown>, rule: RiskRule): string {
    const parts: string[] = [rule.description];
    if (toolName === "shell_exec" && params.command) parts.push("cmd: " + params.command);
    if (toolName === "browser_run_batch" && params.steps) parts.push("steps: " + (Array.isArray(params.steps) ? params.steps.length : "?"));
    if (toolName === "vault_write" && params.path) parts.push("target: " + params.path);
    if (toolName === "wechat_publish" && params.path) parts.push("draft: " + params.path);
    return parts.join(" | ");
  }
}
