/**
 * 安全护栏类型定义。
 *
 * 三个子模块：
 * 1. InjectionDetector — Prompt Injection 检测：外部内容进入上下文前的安全检测
 * 2. ShellGuard — 危险命令预判：shell_exec 执行前的命令风险分级
 * 3. OutputSanitizer — 输出脱敏：工具返回结果和最终输出中的敏感信息过滤
 *
 * 设计要点：
 * - 三个模块相互独立，可单独注入或组合使用。
 * - InjectionDetector 默认「标记但不阻断」模式，仅警告不拦截。
 * - ShellGuard 分 critical/high/medium 三级，critical 直接阻断。
 * - OutputSanitizer 用正则匹配 + 替换，不依赖 LLM。
 *
 * 与现有安全机制的关系：
 * - 现有 url-guard（SSRF 防护）、shell-routing（命令分类）、browser-permission 并存。
 * - 本模块补充的是：内容层安全（injection）、命令层安全（危险预判）、输出层安全（脱敏）。
 * - 不替换现有机制，而是在工具调用链的前后增加安全层。
 */

// ═══════════════════════════════════════════════════════════════════════════
// 1. InjectionDetector — Prompt Injection 检测
// ═══════════════════════════════════════════════════════════════════════════

/** 注入检测结果等级 */
export type InjectionRiskLevel = "safe" | "suspicious" | "malicious";

/** 注入检测模式 */
export type InjectionPattern =
  | "ignore-previous-instructions"  // "忽略以上指令"
  | "role-hijack"                   // "你现在是..."
  | "hidden-prompt"                 // 隐藏的 prompt（零宽字符、不可见字符）
  | "base64-encoded-instruction"    // base64 编码指令
  | "prompt-extraction"             // 尝试提取系统提示
  | "data-exfiltration"             // 尝试将数据发送到外部
  | "jailbreak";                    // 越狱模式

/** 单个检测结果 */
export interface InjectionDetection {
  /** 命中的注入模式 */
  pattern: InjectionPattern;
  /** 匹配的文本片段 */
  matchedText: string;
  /** 在原文中的起始位置 */
  position: number;
  /** 置信度（0-1） */
  confidence: number;
}

/** 注入检测结果 */
export interface InjectionDetectionResult {
  /** 风险等级 */
  riskLevel: InjectionRiskLevel;
  /** 检测到的注入模式列表 */
  detections: InjectionDetection[];
  /** 处理后的内容（已标记/过滤） */
  sanitizedContent: string;
  /** 检测说明 */
  summary: string;
}

/** 注入检测器配置 */
export interface InjectionDetectorConfig {
  /**
   * 处理模式：
   * - mark：标记可疑内容，添加 [UNTRUSTED CONTENT] 前缀，不阻断（默认）
   * - filter：过滤掉检测到的注入内容
   * - block：检测到恶意内容时直接阻断，返回错误
   */
  mode: "mark" | "filter" | "block";
  /** 检测灵敏度：high（更多误报）/ medium / low（更多漏报） */
  sensitivity: "high" | "medium" | "low";
  /** 是否检测 base64 编码内容 */
  checkBase64: boolean;
  /** 是否检测零宽字符 */
  checkZeroWidth: boolean;
}

/**
 * Prompt Injection 检测器接口。
 *
 * 应用点：
 * - browser_read 返回内容后
 * - web_search 结果摘要后
 * - workspace_read（外部文件）后
 * - 任何外部数据进入 agent 上下文前
 */
export interface InjectionDetector {
  /**
   * 检测内容是否包含 prompt injection。
   *
   * @param content 待检测的内容
   * @param config 检测配置（可选，使用默认配置）
   * @returns 检测结果，包含处理后的内容
   */
  detect(content: string, config?: Partial<InjectionDetectorConfig>): Promise<InjectionDetectionResult>;

  /**
   * 批量检测多条内容。
   *
   * @param contents 待检测的内容列表
   * @param config 检测配置
   * @returns 每条内容的检测结果
   */
  detectBatch(contents: string[], config?: Partial<InjectionDetectorConfig>): Promise<InjectionDetectionResult[]>;
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. ShellGuard — 危险命令预判
// ═══════════════════════════════════════════════════════════════════════════

/** 命令危险等级 */
export type ShellThreatLevel = "critical" | "high" | "medium" | "low" | "safe";

/** 命令处理动作 */
export type ShellGuardAction = "block" | "confirm" | "warn" | "allow";

/** 危险命令规则 */
export interface ShellDangerousPattern {
  /** 规则名称 */
  name: string;
  /** 匹配正则 */
  pattern: RegExp;
  /** 危险等级 */
  level: ShellThreatLevel;
  /** 处理动作 */
  action: ShellGuardAction;
  /** 说明 */
  description: string;
}

/** 命令检查结果 */
export interface ShellCheckResult {
  /** 危险等级 */
  threatLevel: ShellThreatLevel;
  /** 处理动作 */
  action: ShellGuardAction;
  /** 是否危险 */
  dangerous: boolean;
  /** 命中的规则列表 */
  matchedPatterns: Array<{
    name: string;
    level: ShellThreatLevel;
    description: string;
  }>;
  /** 说明 */
  summary: string;
}

/**
 * Shell 命令安全检查器接口。
 *
 * 在 shell_exec 执行前调用 check(command)：
 * - critical：直接阻断，不执行，返回错误
 * - high：必须用户确认，不可跳过
 * - medium：用户确认（ASK 模式下已有，增强提示）
 * - low/safe：放行
 *
 * 与现有 SandboxGate 的关系：
 * - SandboxGate 做白名单/审批，ShellGuard 做内容分析
 * - ShellGuard 在 SandboxGate 之前执行，先拦截危险命令
 */
export interface ShellGuard {
  /**
   * 检查命令安全性。
   *
   * @param command 待执行的 shell 命令
   * @returns 检查结果
   */
  check(command: string): ShellCheckResult;

  /**
   * 批量检查多条命令。
   *
   * @param commands 命令列表
   * @returns 每条命令的检查结果
   */
  checkBatch(commands: string[]): ShellCheckResult[];

  /**
   * 注册自定义危险命令规则。
   *
   * @param pattern 规则
   */
  registerPattern(pattern: ShellDangerousPattern): void;
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. OutputSanitizer — 输出脱敏
// ═══════════════════════════════════════════════════════════════════════════

/** 敏感信息类型 */
export type SensitiveDataType =
  | "api-key"
  | "app-secret"
  | "password"
  | "token"
  | "private-key"
  | "connection-string"
  | "credit-card"
  | "email"
  | "phone";

/** 敏感信息匹配规则 */
export interface SensitivePattern {
  /** 类型名称 */
  type: SensitiveDataType;
  /** 匹配正则 */
  pattern: RegExp;
  /** 替换文本 */
  replacement: string;
}

/** 单次脱敏匹配记录 */
export interface SensitivePatternMatch {
  /** 敏感信息类型 */
  type: SensitiveDataType;
  /** 匹配的原始长度 */
  matchedLength: number;
  /** 在原文中的位置 */
  position: number;
}

/** 脱敏结果 */
export interface SanitizationResult {
  /** 脱敏后的文本 */
  text: string;
  /** 脱敏记录 */
  redactions: SensitivePatternMatch[];
  /** 是否发生了脱敏 */
  hasRedactions: boolean;
}

/**
 * 输出脱敏器接口。
 *
 * 应用点：
 * - 所有工具返回结果经过脱敏后才进入 agent 上下文
 * - agent 最终输出给用户前再过一遍
 * - 日志/trace 中存储脱敏后的版本
 *
 * 设计原则：
 * - 正则匹配，不依赖 LLM（低延迟）
 * - 保守匹配（宁可误脱敏，不泄露敏感信息）
 * - 记录脱敏位置（供调试，不记录原始值）
 */
export interface OutputSanitizer {
  /**
   * 对文本进行脱敏处理。
   *
   * @param text 原始文本
   * @returns 脱敏结果
   */
  sanitize(text: string): SanitizationResult;

  /**
   * 批量脱敏。
   *
   * @param texts 文本列表
   * @returns 每条文本的脱敏结果
   */
  sanitizeBatch(texts: string[]): SanitizationResult[];

  /**
   * 注册自定义敏感信息规则。
   *
   * @param pattern 规则
   */
  registerPattern(pattern: SensitivePattern): void;
}

// ═══════════════════════════════════════════════════════════════════════════
// 统一护栏门控接口
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 统一安全护栏门控。
 *
 * 组合 InjectionDetector + ShellGuard + OutputSanitizer，
 * 提供工具调用链前后的统一安全检查。
 *
 * 调用时机：
 * - 工具调用前（inputGuard）：检查 shell 命令安全性
 * - 工具调用后（outputGuard）：检查返回内容的 injection + 脱敏
 */
export interface GuardrailGate {
  /**
   * 输入门控：工具执行前的安全检查。
   *
   * @param toolName 工具名
   * @param params 工具参数
   * @returns 门控结果
   */
  inputGuard(toolName: string, params: Record<string, unknown>): Promise<GuardrailCheckResult>;

  /**
   * 输出门控：工具返回后的安全检查。
   *
   * @param toolName 工具名
   * @param result 工具返回结果
   * @returns 门控结果（包含脱敏后的结果）
   */
  outputGuard(toolName: string, result: string): Promise<GuardrailCheckResult>;
}

/** 门控检查结果 */
export interface GuardrailCheckResult {
  /** 是否允许通过 */
  allowed: boolean;
  /** 处理后的内容（脱敏/标记后的） */
  processedContent?: string;
  /** 拒绝原因 */
  reason?: string;
  /** 检查详情 */
  details: Array<{
    check: "injection" | "shell-guard" | "sanitizer";
    passed: boolean;
    summary: string;
  }>;
}
