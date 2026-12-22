/**
 * TaskSnapshot — 双轨统一的检查点快照格式（agent-runtime-impl design 决策 2）。
 *
 * 可选字段 + version 判别：恢复逻辑按字段存在性分派轨道，
 * 避免联合类型在 JSON 序列化边的判别符丢失问题。
 *
 * - OpenAI 轨：messages 携带 working 数组快照（显式对话状态）
 * - Anthropic 轨：anthropicSession 携带 SDK session 引用（transcript 由
 *   SDK 持久化到本地 JSONL，CLAUDE_CONFIG_DIR 可重定向）
 */

import type { RunnerMessage, RunnerTodoItem } from "@zero/agent-types";
import type { TaskArtifact } from "./index.js";

/** Anthropic 轨会话引用：恢复时传给 SDK query({ options: { resume } }) */
export interface AnthropicSessionRef {
  readonly sessionId: string;
  /** 恢复到指定消息（SDKAssistantMessage.uuid）；缺省 = 最新 */
  readonly resumeAtUuid?: string;
}

export interface TaskSnapshot {
  /** 快照格式版本（当前 1；恢复逻辑按 version 分派） */
  readonly version: 1;
  /** 已完成的轮次（恢复后 maxRounds 计算基准） */
  readonly roundIndex: number;
  /** OpenAI 轨：完整对话状态（working 数组深拷贝） */
  readonly messages?: RunnerMessage[];
  /** Anthropic 轨：SDK 会话引用 */
  readonly anthropicSession?: AnthropicSessionRef;
  /** todo 清单快照（getPendingTodos 引用进程级全局，重启后丢失，必须持久化） */
  readonly todos?: RunnerTodoItem[];
  /** 委派链（orchestrator 的 chain） */
  readonly chain?: string[];
  /** 死在等审批时的挂起审批（恢复时重新投递 ApprovalBridge） */
  readonly pendingApproval?: {
    requestId: string;
    operation: string;
    risk: string;
    description: string;
  };
  /** 已产出产物 */
  readonly artifacts: TaskArtifact[];
  /** 终态文本（completed / failed 时） */
  readonly finalText?: string;
  /** 失败原因（failed 时） */
  readonly failReason?: string;
}

/** 判别快照属于哪条轨道（恢复分派用） */
export function snapshotTrack(snapshot: TaskSnapshot): "openai" | "anthropic" | "unknown" {
  if (snapshot.messages && snapshot.messages.length > 0) return "openai";
  if (snapshot.anthropicSession?.sessionId) return "anthropic";
  return "unknown";
}
