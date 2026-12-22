/**
 * 工具相关基础类型。被 runner / orchestrator / 业务层共享。
 *
 * 设计要点：`Tool` / `ToolDefinition` / `ToolResult` 是 provider-agnostic 的核心抽象，
 * 不绑定 Anthropic / OpenAI 任何协议。各 runner 在内部把它适配到具体协议。
 */

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties?: boolean;
  };
}

export interface ToolResultImage {
  /** Image MIME type, e.g. image/png, image/jpeg, image/webp, image/gif. */
  mediaType: string;
  /** Base64 encoded image bytes without data: URI prefix. */
  data: string;
  /** Optional descriptive label shown alongside the image. */
  label?: string;
}

export interface ToolResult {
  success: boolean;
  data: unknown;
  error?: string;
  /** Optional multimodal images produced by the tool; injected into LLM input only when the model supports vision. */
  images?: ToolResultImage[];
}

export interface Tool {
  definition: ToolDefinition;
  execute: (params: Record<string, unknown>) => Promise<ToolResult>;
}

/**
 * 命令执行审批契约（provider-agnostic）。
 *
 * @deprecated 门控已上移到调度层 PolicyEngine（agent-security-impl）：
 * 宿主经 RunOptions.policy 注入 @zero/agent-security 的 PolicyEngine，
 * anthropic canUseTool / openai dispatch / MCP toMcpTool 三卡点统一判定。
 * 本接口仅作仓库外宿主过渡期兼容，下个清理窗口删除。
 *
 * shell_exec / CLI yaml 工具在真正 spawn 子进程前调用 `gate.check(command)`：
 * - 返回 allow → 放行执行；
 * - 返回 deny → 直接返回失败结果，不执行命令。
 *
 * 具体实现（白名单 / 前端询问 / 会话记忆）由业务层注入，共享包不感知。
 * 不注入时工具按「无沙盒」旧行为直接执行，保持向后兼容。
 */
export interface SandboxCheckOptions {
  /** 命令来源标识，如 "shell_exec" / "cli:my-tool" */
  source?: string;
}

export interface SandboxCheckResult {
  decision: "allow" | "deny";
  /** deny 时给出原因（透传给 LLM / UI） */
  reason?: string;
  /** 是否命中会话级同类放行记忆 */
  fromMemory?: boolean;
}

export interface SandboxGate {
  check(command: string, opts?: SandboxCheckOptions): Promise<SandboxCheckResult>;
}

/**
 * 从 ToolFactoryCtx 取沙盒审批器（若存在）。
 * ctx 是索引签名对象，沙盒由业务层按需塞入 `ctx.sandbox`。
 *
 * @deprecated 门控已上移到调度层 PolicyEngine（agent-security-impl），
 * 过渡期兼容用，下个清理窗口删除。
 */
export function getSandboxGate(ctx: Record<string, unknown> | undefined): SandboxGate | undefined {
  const g = ctx?.sandbox;
  return typeof g === "object" && g !== null && typeof (g as SandboxGate).check === "function"
    ? (g as SandboxGate)
    : undefined;
}

/** Browser write-batch approval (Desktop follow-user). Injected as ctx.browserPermission. */
export type BrowserActionClass = "navigate" | "act" | "eval";

/** One planned DOM target for confirm-phase page overlay */
export interface BrowserHighlightTarget {
  selector: string;
  label: string;
}

export interface BrowserBatchCheckInput {
  origin: string;
  actionClasses: BrowserActionClass[];
  stepsPreview: string[];
  tabId?: string;
  url?: string;
  title?: string;
  firstSelector?: string;
  /** Concrete fill/click targets for in-page numbered preview */
  highlightTargets?: BrowserHighlightTarget[];
  source?: string;
  rationale?: string;
}

export interface BrowserPermissionCheckResult {
  decision: "allow" | "deny";
  reason?: string;
  fromMemory?: boolean;
}

/**
 * @deprecated 门控已上移到调度层 PolicyEngine（agent-security-impl），
 * 过渡期兼容用，下个清理窗口删除。
 */
export interface BrowserPermissionGate {
  check(batch: BrowserBatchCheckInput): Promise<BrowserPermissionCheckResult>;
}

/**
 * @deprecated 门控已上移到调度层 PolicyEngine（agent-security-impl），
 * 过渡期兼容用，下个清理窗口删除。
 */
export function getBrowserPermissionGate(
  ctx: Record<string, unknown> | undefined,
): BrowserPermissionGate | undefined {
  const g = ctx?.browserPermission;
  return typeof g === "object" && g !== null && typeof (g as BrowserPermissionGate).check === "function"
    ? (g as BrowserPermissionGate)
    : undefined;
}
/**
 * Gate for file write/edit operations.
 * If a path is inside an authorized workspace, auto-approve (silent write).
 * Otherwise return "external" and let the tool reject the write (fallback mode
 * has no IDE view to review external changes).
 *
 * Per `openspec/changes/redirect-file-edits-to-vscode-provider/specs/sandbox-file-edit-approval/spec.md`:
 * diff snapshots, FileDiffEvent, and rollback were removed; the IDE Source
 * Control view is now the single owner of file-change diff presentation.
 *
 * @deprecated 门控已上移到调度层 PolicyEngine（agent-security-impl）的 file 域，
 * 过渡期兼容用，下个清理窗口删除。
 */
export interface FileEditGate {
  checkPath(filePath: string): "workspace" | "external";
  /**
   * Request user approval for writing to a path outside the workspace.
   * Returns "allow" or "deny".
   */
  requestApproval(filePath: string): Promise<"allow" | "deny">;
}

/**
 * Gate for file_read operations.
 * - workspace: path inside authorized workspace → auto-allow
 * - external: path outside workspace → request user approval
 *
 * @deprecated 门控已上移到调度层 PolicyEngine（agent-security-impl）的 file 域，
 * 过渡期兼容用，下个清理窗口删除。
 */
export interface FileReadGate {
  /** 检查路径是否在授权工作区内 */
  checkPath(filePath: string): "workspace" | "external";
  /** 请求用户审批读取工作区外文件；返回 allow / deny */
  requestApproval(filePath: string): Promise<"allow" | "deny">;
}
