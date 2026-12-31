import { z } from "zod";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { RunnerTool } from "@zero/agent-types";
import { LlmQuotaError, LlmProviderError } from "@zero/agent-types";
import { toAllowedToolNames, toToolAliases } from "@zero/agent-mcp";
import { buildToolErrorWirePayload } from "./openai-runner.js";

/** MCP server 名，工具最终名形如 mcp__zero__<tool> */
export const ZERO_MCP_NAME = "zero";

/**
 * 工具执行抛出 LLM 配额/Provider 错误时，SDK 默认会把它包tool_result(is_error=true)
 * 让模型继续推理，但这条路quota 类失败是错的——剩余预算会被白白吃光，且顶 * chat 路由也拿不到结构quota 事件 *
 * `FatalErrorSink` SdkRunner 在创MCP server 时注入一个外接错 *   1. 工具 throw LlmQuotaError MCP 适配层先把它写进 box（去重） *   2. 触发 sink.onFatal() Runner 在那abort() *   3. SDK abort 提前结束循环，Runner finally 里检测到 box 非空，把这个 *      "再抛出来"，覆盖掉 abort 引发AbortError，让上游 catch 仍然能拿typed
 *      LlmQuotaError */
export interface FatalErrorSink {
  /** 写入致命错误（典型为 LlmQuotaError，可扩展*/
  capture: (err: Error) => void;
  /** SDK 创建时回abort 触发器；MCP 工具命中致命错误时调*/
  onFatal: () => void;
}

/**
 * 把单JSON Schema 节点递归转成 zod 类型 * 支持 string（含 enum number / integer / boolean / array（含嵌套 items object（含嵌套 properties） */
function jsonSchemaToZod(prop: {
  type?: string;
  description?: string;
  enum?: string[];
  items?: unknown;
  properties?: unknown;
  required?: string[];
}): z.ZodTypeAny {
  let zodType: z.ZodTypeAny;

  switch (prop.type) {
    case "string":
      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        zodType = z.enum(prop.enum as [string, ...string[]]);
      } else {
        zodType = z.string();
      }
      break;
    case "number":
      zodType = z.number();
      break;
    case "integer":
      zodType = z.number().int();
      break;
    case "boolean":
      zodType = z.boolean();
      break;
    case "array": {
      const itemsSchema = prop.items as
        | { type?: string; description?: string; enum?: string[]; items?: unknown; properties?: unknown; required?: string[] }
        | undefined;
      const itemZod = itemsSchema ? jsonSchemaToZod(itemsSchema) : z.any();
      zodType = z.array(itemZod);
      break;
    }
    case "object": {
      const objProps = (prop.properties || {}) as Record<string, { type?: string; description?: string; enum?: string[]; items?: unknown; properties?: unknown; required?: string[] }>;
      const objRequired = new Set(prop.required || []);
      const objShape: Record<string, z.ZodTypeAny> = {};
      for (const [k, v] of Object.entries(objProps)) {
        const vZod = jsonSchemaToZod(v);
        objShape[k] = objRequired.has(k) ? vZod : vZod.optional();
      }
      zodType = Object.keys(objShape).length > 0 ? z.object(objShape) : z.record(z.string(), z.any());
      break;
    }
    default:
      zodType = z.any();
  }

  if (prop.description) zodType = zodType.describe(prop.description);
  return zodType;
}

/**
 * JSON Schema properties 转成 zod raw shape（递归，保留嵌套结构） */
function jsonSchemaToZodShape(schema: RunnerTool["inputSchema"]): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  const required = new Set(schema.required || []);
  const props = schema.properties || {};

  for (const [key, rawProp] of Object.entries(props)) {
    const zodType = jsonSchemaToZod(rawProp as Parameters<typeof jsonSchemaToZod>[0]);
    if (!required.has(key)) shape[key] = zodType.optional();
    else shape[key] = zodType;
  }

  return shape;
}

/** RunnerTool SDK tool() */
function toSdkTool(t: RunnerTool, fatalSink?: FatalErrorSink) {
  return tool(
    t.name,
    t.description,
    jsonSchemaToZodShape(t.inputSchema),
    async (args: Record<string, unknown>) => {
      try {
        const r = await t.execute(args);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(r.success ? r.data : buildToolErrorWirePayload(r)),
            },
          ],
        };
      } catch (e) {
        // 关键路径：sub-agent 触发LlmQuotaError 必须冒泡到顶chat 路由
        // 这里把它写进 sink abort 顶层 SDK 循环，由 SdkRunner finally rethrow
        // 同时仍然SDK 返回一tool_result，避免它在等待消息流时挂死
        if (fatalSink && (e instanceof LlmQuotaError || e instanceof LlmProviderError)) {
          fatalSink.capture(e);
          fatalSink.onFatal();
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: `[fatal] ${e.name}: ${e.message}`,
                  fatal: true,
                }),
              },
            ],
          };
        }
        // 其他异常：透传is_error 文本，由 SDK 包装tool_result(is_error=true)
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ error: msg }),
            },
          ],
        };
      }
    },
  );
}

/**
 * RunnerTool[]（按角色白名单构造）创建进程MCP server * 工具入口完全由调用方控制 *
 * 可选传`fatalSink`：sub-agent LlmQuotaError 时，先写sink abort 顶层 */
export function createZeroMcpServerFromRunnerTools(tools: RunnerTool[], fatalSink?: FatalErrorSink) {
  return createSdkMcpServer({
    name: ZERO_MCP_NAME,
    version: "1.0.0",
    tools: tools.map((t) => toSdkTool(t, fatalSink)),
  });
}

/** 工具MCP 全名列表：mcp__zero__<tool>（用allowedTools*/
export function toAllowedToolNamesFromRunnerTools(tools: RunnerTool[]): string[] {
  return toAllowedToolNames(tools, ZERO_MCP_NAME);
}

/**
 * 工具短名 MCP 全名映射，喂SDK `toolAliases` * 当模型按短名（`glob` / `grep` / `file_read` / `vault_read` …）发起 `tool_use` 时，
 * SDK 在名字解析阶段把它重定向`mcp__zero__<name>` 的实际实现，避免 "No such tool
 * available" 错误。这也是 system prompt 里给模型展示短名的前提 *
 * 我们注册的工具名都是 snake_case / 小写，跟 SDK 内置工具（PascalCase：Glob/Grep/Bash…）
 * 不冲突；即便冲突也只影响模型按短名调用的路径，allowedTools 仍只白名mcp__zero__* */
export function toToolAliasesFromRunnerTools(tools: RunnerTool[]): Record<string, string> {
  return toToolAliases(tools, ZERO_MCP_NAME);
}
