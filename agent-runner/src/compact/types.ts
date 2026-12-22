import type { RunnerMessage, SummaryLlmClient as SummaryLlmClientType } from "@zero/agent-types";

export type SummaryLlmClient = SummaryLlmClientType;

export interface CompactorOptions {
  llmClient: SummaryLlmClientType;
  strategy?: import("@zero/agent-types").CompactStrategy;
  params: import("@zero/agent-types").CompactParams;
  signal?: AbortSignal;
  onCompact?: (event: import("@zero/agent-types").CompactEvent) => void;
}

export function messageToText(msg: RunnerMessage): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "tool_use") return "[tool_use: " + b.name + "(" + JSON.stringify(b.input) + ")]";
      if (b.type === "tool_result") return "[tool_result: " + b.content + "]";
      if (b.type === "image") return "[image]";
      return "[unknown]";
    })
    .join("\n");
}
