export interface ApprovalCorrelation {
  /** 审批轨道：tool=runner policyBridge / task=host approvalDecider / workflow=workflow policyBridge */
  track: "tool" | "task" | "workflow";
  /** 关联 id（planId:stepId / taskId / workflowRunId:stepId 等，由调用方定义） */
  id: string;
  /** 发起窗口（多窗口宿主用于审批弹窗路由；单窗可省） */
  windowId?: string;
  /** 所属 Swarm ID（Swarm 场景可选透传） */
  swarmId?: string;
  /** 所属 Worker ID（Swarm 场景可选透传） */
  workerId?: string;
  /** Worker 关联工作树路径（Phase 1 预留为空或主工作区只读路径） */
  worktreePath?: string;
}

/** 三轨归一后的审批请求（桥的 ask 输入） */
export interface ApprovalRequest {
  operation: string;
  risk: string;
  /** A 轨独有：deny/prompt 原因（B/B' 轨为 description 语义） */
  reason?: string;
  /** A 轨独有：工具名（本身即 correlation 键之一） */
  toolName?: string;
  /** A 轨独有：工具入参 */
  input?: Record<string, unknown>;
  correlation?: ApprovalCorrelation;
}

export interface ApprovalRequester { ask(request: ApprovalRequest): Promise<"allow" | "deny">; }
export interface ApprovalDecisionPort extends ApprovalRequester {
  decide(id: string, decision: "allow" | "deny"): boolean;
}
