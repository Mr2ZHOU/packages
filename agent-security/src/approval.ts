export interface ApprovalCorrelation {
  /** 审批轨道：tool=runner policyBridge / task=host approvalDecider / workflow=workflow policyBridge */
  track: "tool" | "task" | "workflow";
  /** 关联 id（planId:stepId / taskId / workflowRunId:stepId 等，由调用方定义） */
  id: string;
  /** 发起窗口（多窗口宿主用于审批弹窗路由；单窗可省） */
  windowId?: string;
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
