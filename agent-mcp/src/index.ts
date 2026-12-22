import type { RunnerTool, Tool, ToolDefinition, ToolResult } from "@zero/agent-types";
import type { PolicyEngine, PolicyRequest } from "@zero/agent-security";

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ToolDefinition["input_schema"];
  execute(input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
}

export interface McpRunnerTool extends McpTool {
  readonly inputSchema: RunnerTool["inputSchema"];
}

export interface McpServerAdapter {
  readonly name: string;
  readonly version: string;
  listTools(): McpTool[];
  registerTool(tool: Tool): void;
  close(): Promise<void>;
}

export interface McpServerOptions {
  name: string;
  version: string;
  signal?: AbortSignal;
  /**
   * 统一安全策略引擎（agent-security-impl）：经 MCP 暴露的工具在包装层判定。
   * deny → 失败结果；prompt → fail-closed（无审批通道）；allow → 执行。
   * 未注入时零开销直通（保持现行为）。
   */
  policy?: PolicyEngine;
  /**
   * policy prompt 决策的审批执行通道（platform-integration-gaps 决策 2/3）。
   * 有 policyBridge → await 征询（allow 执行 / deny 拒绝）；无 → fail-closed。
   * Bridge 抛异常按 deny 处理。与 RunOptions.policyBridge 同形状。
   */
  policyBridge?: (p: {
    operation: string;
    risk: string;
    reason: string;
    toolName: string;
    input: Record<string, unknown>;
  }) => Promise<"allow" | "deny">;
}

/** 为 policy 判定生成结构化 target 摘要（与 runner 卡点同款） */
function summarizeToolTarget(toolName: string, input: Record<string, unknown>): string {
  const keys = ["command", "script", "path", "filePath", "url", "pattern", "query", "dirPath"];
  const parts: string[] = [];
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) {
      parts.push(`${k}: ${v.slice(0, 500)}`);
    }
  }
  if (parts.length === 0) {
    try {
      return `${toolName} ${JSON.stringify(input).slice(0, 500)}`;
    } catch {
      return toolName;
    }
  }
  return parts.join(" | ");
}

/** policyBridge 审批征询参数（与 RunOptions.policyBridge 同形状） */
export interface PolicyBridgeRequest {
  operation: string;
  risk: string;
  reason: string;
  toolName: string;
  input: Record<string, unknown>;
}

export type PolicyBridge = (p: PolicyBridgeRequest) => Promise<"allow" | "deny">;

export function toMcpTool(
  tool: Tool,
  signal?: AbortSignal,
  policy?: PolicyEngine,
  policyBridge?: PolicyBridge,
): McpTool {
  return {
    name: tool.definition.name,
    description: tool.definition.description,
    inputSchema: tool.definition.input_schema,
    execute: async (input, executionSignal = signal) => {
      if (executionSignal?.aborted) {
        return { success: false, data: null, error: "operation cancelled" };
      }
      // ── policy 卡点（agent-security-impl）：MCP 暴露工具的统一门控 ──
      // 未注入 policy 时零开销直通。
      if (policy) {
        const policyRequest: PolicyRequest = {
          domain: "command",
          action: tool.definition.name,
          target: summarizeToolTarget(tool.definition.name, input),
          role: "agent",
          context: { toolName: tool.definition.name, input },
        };
        const decision = await policy.evaluate(policyRequest, { roots: [], deniedPaths: [], allowedHosts: [] });
        if (decision.decision === "deny") {
          return { success: false, data: null, error: `denied by policy: ${decision.reason}` };
        }
        if (decision.decision === "prompt") {
          // prompt 决策（platform-integration-gaps 决策 3）：有 policyBridge
          // → await 征询（allow 执行 / deny 拒绝）；无 → fail-closed 拒绝。
          // Bridge 抛异常按 deny 处理（fail-closed 贯穿）。
          if (!policyBridge) {
            return { success: false, data: null, error: `approval required by policy and no approval channel available: ${decision.reason}` };
          }
          try {
            const verdict = await policyBridge({
              operation: policyRequest.action,
              risk: decision.assessedRisk,
              reason: decision.reason,
              toolName: tool.definition.name,
              input,
            });
            if (verdict === "deny") {
              return { success: false, data: null, error: `denied by approval bridge: ${decision.reason}` };
            }
          } catch (err) {
            return { success: false, data: null, error: `approval bridge failed (fail-closed): ${err instanceof Error ? err.message : String(err)}` };
          }
        }
      }
      try {
        const execution = tool.execute(input);
        if (!executionSignal) return await execution;
        return await Promise.race([
          execution,
          new Promise<ToolResult>((resolve) => {
            executionSignal.addEventListener("abort", () => {
              resolve({ success: false, data: null, error: "operation cancelled" });
            }, { once: true });
          }),
        ]);
      } catch (error) {
        return {
          success: false,
          data: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

export function createMcpServer(options: McpServerOptions): McpServerAdapter {
  const tools = new Map<string, McpTool>();
  const controller = new AbortController();
  return {
    name: options.name,
    version: options.version,
    listTools: () => [...tools.values()],
    registerTool: (tool) => {
      tools.set(tool.definition.name, toMcpTool(tool, controller.signal, options.policy, options.policyBridge));
    },
    close: async () => {
      controller.abort();
      tools.clear();
    },
  };
}


export function createMcpToolRegistry(tools: Tool[], signal?: AbortSignal, policy?: PolicyEngine, policyBridge?: PolicyBridge): McpTool[] {
  return tools.map((tool) => toMcpTool(tool, signal, policy, policyBridge));
}

export function toMcpRunnerTool(tool: RunnerTool, signal?: AbortSignal): McpRunnerTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    execute: async (input, executionSignal = signal) => {
      if (executionSignal?.aborted) return { success: false, data: null, error: "operation cancelled" };
      try {
        const execution = tool.execute(input);
        if (!executionSignal) return await execution;
        return await Promise.race([
          execution,
          new Promise<ToolResult>((resolve) => executionSignal.addEventListener("abort", () => resolve({ success: false, data: null, error: "operation cancelled" }), { once: true })),
        ]);
      } catch (error) {
        return { success: false, data: null, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export function toAllowedToolNames(tools: RunnerTool[], name = "zero"): string[] {
  return tools.map((item) => `mcp__${name}__${item.name}`);
}

export function toToolAliases(tools: RunnerTool[], name = "zero"): Record<string, string> {
  return Object.fromEntries(tools.map((item) => [item.name, `mcp__${name}__${item.name}`]));
}

// ── client 侧（agent-media-impl）：消费外部 MCP server ──
export {
  McpStdioClient,
  externalMcpTool,
  extractToolPayload,
  type McpStdioClientOptions,
  type ExternalToolInfo,
  type ExternalToolSchema,
} from "./stdio-client.js";
