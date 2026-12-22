/**
 * �?agent 调度过程中产生的「编排事件」联合类型�? *
 * 显式替代�?`RunnerCallbacks.__delegateStart` 等隐式反�?hook（参�?design.md Decision 3）�? * - orchestrator 包内部触发；
 * - runner 包零依赖（runner 完全不感知调度，只透传 callbacks）；
 * - 业务/扩展端只需实现 `onOrchestrationEvent(ev)`，按 `ev.type` 分发�?SSE / webview.postMessage�? *
 * 为保�?PR-1 不动 runtime 行为，本 PR 让旧 `__hook` 字段与本事件并行存在 1 个版本，
 * 下个 change 再统一切到本事件并删除�?hooks（见 design.md "Risks / Trade-offs"）�? */

export type OrchestrationEvent =
  | { type: "delegate_start"; role: string; task: string; depth: number }
  | {
      type: "delegate_progress";
      role: string;
      toolsCompleted: number;
      currentTool: string;
      depth: number;
    }
  | {
      type: "delegate_end";
      role: string;
      summary: string;
      artifacts: string[];
      depth: number;
    }
  | { type: "handoff_start"; from: string; to: string; task: string; depth: number }
  | {
      type: "handoff_end";
      from: string;
      to: string;
      summary: string;
      artifacts: string[];
      depth: number;
    }
  | { type: "ask_agent_start"; role: string; question: string; depth: number }
  | { type: "ask_agent_end"; role: string; answer: string; depth: number }
  | {
      type: "pipeline_start";
      steps: Array<{ role: string; task: string; useArtifactsFrom?: number; context?: string }>;
      depth: number;
    }
  | { type: "pipeline_step_start"; index: number; role: string; task: string; depth: number }
  | {
      type: "pipeline_step_end";
      index: number;
      result: {
        index: number;
        role: string;
        task: string;
        summary: string;
        artifacts: string[];
        toolCalls: number;
        durationMs: number;
        success: boolean;
        error?: string;
      };
      depth: number;
    }
  | {
      type: "pipeline_end";
      results: Array<{
        index: number;
        role: string;
        task: string;
        summary: string;
        artifacts: string[];
        toolCalls: number;
        durationMs: number;
        success: boolean;
        error?: string;
      }>;
      finalArtifacts: string[];
      totalDurationMs: number;
      success: boolean;
      depth: number;
    }
  | {
      type: "parallel_start";
      tasks: Array<{ role: string; task: string; context?: string }>;
      depth: number;
    }
  | {
      type: "parallel_end";
      results: Array<{
        index: number;
        role: string;
        task: string;
        summary: string;
        artifacts: string[];
        toolCalls: number;
        durationMs: number;
        success: boolean;
        error?: string;
      }>;
      finalArtifacts: string[];
      totalDurationMs: number;
      success: boolean;
      depth: number;
    };
;
