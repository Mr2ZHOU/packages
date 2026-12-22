export interface AskUserOption {
  label: string;
  description?: string;
}

export interface AskUserRequest {
  requestId: string;
  question: string;
  options?: AskUserOption[];
  createdAt: number;
  expiresAt?: number;
}

export type AskUserAnswer =
  | { status: "answered"; value: string | string[] }
  | { status: "cancelled" | "expired"; reason: string };

export interface AskUserResolver {
  ask(request: Omit<AskUserRequest, "requestId" | "createdAt">): Promise<AskUserAnswer>;
  resolve(requestId: string, value: string | string[]): boolean;
  cancel(requestId: string, reason?: string): boolean;
}

export interface AskUserListeners {
  onRequest(request: AskUserRequest): void;
  onExpired?(requestId: string): void;
}

export type ApprovalMode = "always" | "risk-based" | "none";
export type ApprovalOperation = "shell" | "file-read" | "file-write" | "browser" | "delegation";
export type ApprovalRisk = "low" | "medium" | "high" | "critical";

/**
 * @deprecated 决策表已并入 @zero/agent-security PolicyEngine 的 approval 域
 * （agent-security-impl：critical 恒 deny / high 恒 prompt / 其余按 mode）。
 * 宿主应改用 RunOptions.policy 注入 PolicyEngine。下个清理窗口删除。
 */
export interface ApprovalPolicy {
  readonly defaults: Record<ApprovalOperation, ApprovalMode>;
  decide(operation: ApprovalOperation, risk: ApprovalRisk): "allow" | "prompt" | "deny";
}

export interface ApprovalDecision {
  decision: "allow" | "prompt" | "deny";
  interactive: boolean;
  reason: string;
}

export interface PendingApproval {
  requestId: string;
  operation: ApprovalOperation;
  risk: ApprovalRisk;
  description: string;
}

export interface ApprovalBridge {
  request(approval: PendingApproval): Promise<"allow" | "deny">;
  cancel(requestId: string): boolean;
}

export class InMemoryApprovalBridge implements ApprovalBridge {
  private readonly pending = new Map<string, (decision: "allow" | "deny") => void>();

  request(approval: PendingApproval): Promise<"allow" | "deny"> {
    return new Promise((resolve) => this.pending.set(approval.requestId, resolve));
  }

  resolve(requestId: string, decision: "allow" | "deny"): boolean {
    const resolve = this.pending.get(requestId);
    if (!resolve) return false;
    this.pending.delete(requestId);
    resolve(decision);
    return true;
  }

  cancel(requestId: string): boolean {
    return this.resolve(requestId, "deny");
  }
}

/**
 * @deprecated 决策表已并入 @zero/agent-security PolicyEngine 的 approval 域
 * （agent-security-impl）。下个清理窗口删除。
 */
export class DefaultApprovalPolicy implements ApprovalPolicy {
  constructor(
    public readonly defaults: Record<ApprovalOperation, ApprovalMode>,
    private readonly deniedOperations: ReadonlySet<ApprovalOperation> = new Set(),
  ) {}

  decide(operation: ApprovalOperation, risk: ApprovalRisk): "allow" | "prompt" | "deny" {
    if (this.deniedOperations.has(operation) || risk === "critical") return "deny";
    if (risk === "high") return "prompt";
    const mode = this.defaults[operation];
    if (mode === "always") return "prompt";
    if (mode === "none") return "allow";
    return risk === "low" ? "allow" : "prompt";
  }

  evaluate(operation: ApprovalOperation, risk: ApprovalRisk): ApprovalDecision {
    const decision = this.decide(operation, risk);
    return {
      decision,
      interactive: decision === "prompt",
      reason: decision === "deny"
        ? "hard safety gate"
        : decision === "prompt"
          ? "interactive approval required"
          : "policy allows non-interactive execution",
    };
  }
}

interface PendingQuestion {
  resolve: (answer: AskUserAnswer) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class InMemoryAskUserResolver implements AskUserResolver {
  private readonly pending = new Map<string, PendingQuestion>();
  private sequence = 0;

  constructor(private readonly listeners?: AskUserListeners) {}

  ask(input: Omit<AskUserRequest, "requestId" | "createdAt">): Promise<AskUserAnswer> {
    const requestId = `ask_${Date.now().toString(36)}_${++this.sequence}`;
    const request: AskUserRequest = { ...input, requestId, createdAt: Date.now() };

    return new Promise<AskUserAnswer>((resolve) => {
      const pending: PendingQuestion = { resolve };
      if (request.expiresAt !== undefined) {
        const delay = Math.max(0, request.expiresAt - Date.now());
        pending.timer = setTimeout(() => {
          if (!this.pending.delete(requestId)) return;
          this.listeners?.onExpired?.(requestId);
          resolve({ status: "expired", reason: "request expired" });
        }, delay);
      }
      this.pending.set(requestId, pending);
      try {
        this.listeners?.onRequest(request);
      } catch (error) {
        this.finish(requestId, {
          status: "cancelled",
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  resolve(requestId: string, value: string | string[]): boolean {
    return this.finish(requestId, { status: "answered", value });
  }

  cancel(requestId: string, reason = "cancelled by user"): boolean {
    return this.finish(requestId, { status: "cancelled", reason });
  }

  pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  private finish(requestId: string, answer: AskUserAnswer): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    this.pending.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve(answer);
    return true;
  }
}
