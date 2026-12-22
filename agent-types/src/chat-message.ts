/**
 * Runner 输入/输出消息的最小抽象（与 provider 无关）。
 *
 * 命名与原 `src/agent-core/types.ts` 保持一致，让 `src/` 可以零修改通过薄壳 re-export。
 */
import type { ToolResult } from "./tool.js";

export interface RunnerMessage {
  role: "user" | "assistant";
  reasoningContent?: string;
  /** 纯文本，或多模态内容块（图片 + 文本 + 工具调用 + 工具结果） */
  content: string | RunnerContentBlock[];
}

export type RunnerContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

/** 单次工具调用的运行期记录（供存储 / SSE 摘要使用） */
export interface RecordedToolCall {
  toolUseId: string;
  name: string;
  params: Record<string, unknown>;
  result: ToolResult;
}

/**
 * 别名：与未来的多 IDE / 多 host 适配器对齐（VSCode webview、Cursor、etc.）。
 * 当前 src/ 仍主要用 RunnerMessage 名，本别名仅供新代码可读性使用。
 */
export type ChatMessage = RunnerMessage;
export type ContentBlock = RunnerContentBlock;
