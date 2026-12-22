/**
 * AskUserQuestionManager —— 模型 AskUserQuestion 工具调用的「人机对话」中枢。
 *
 * 设计与 SandboxManager 对称：进程级单例 + listener 注入。
 * chat.ts 在每个请求开始时 setListeners 把 SSE 通道挂上，请求结束解挂。
 */

/** 单个问题的选项 */
export interface AskQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

/** 单个问题（对齐 SDK AskUserQuestionInput.questions[i]） */
export interface AskQuestionItem {
  question: string;
  header: string;
  options: AskQuestionOption[];
  multiSelect?: boolean;
}

/**
 * 经 SSE 下发到前端的事件载荷。
 * questions 1-4 个；每个 options 2-4 个，且不含 "Other"（前端按 SDK 协议自动补）。
 */
export interface AskUserQuestionEvent {
  /** 唯一 id，前端回写时带上 */
  id: string;
  /** 关联的 tool_use_id（调试/对账用，前端一般不展示） */
  toolUseId?: string;
  questions: AskQuestionItem[];
  /** 发起时间（ms） */
  createdAt: number;
}

export interface AskQuestionExpiredEvent {
  id: string;
  reason: string;
}

export interface AskUserListeners {
  onRequest: (req: AskUserQuestionEvent) => void;
  onExpired?: (ev: AskQuestionExpiredEvent) => void;
}

/**
 * 前端回写的答案结构。
 * 外层按问题顺序排列；内层是所选 label 数组（multiSelect 时多个）。
 */
export type AskUserAnswers = string[][];

export type AskUserResolution =
  | { status: "answered"; answers: AskUserAnswers }
  | { status: "cancelled"; reason: string };

export interface AskOptions {
  /** 关联的 tool_use_id（来自 onUserDialog 的 request.toolUseID） */
  toolUseId?: string;
  /** 询问超时 ms；无超时，一直等待用户选择 */
  askTimeoutMs?: number;
  /** SDK onUserDialog 传入的 signal：连接断开时 abort，同步取消 */
  signal?: AbortSignal;
}

let counter = 0;
function genId(): string {
  counter = (counter + 1) % 1_000_000;
  return `ask_${Date.now().toString(36)}_${counter}`;
}

interface PendingEntry {
  resolve: (r: AskUserResolution) => void;
  onAbort: (() => void) | null;
}

export class AskUserQuestionManagerImpl {
  /** 进行中的提问：requestId -> entry */
  private pending = new Map<string, PendingEntry>();
  /** SSE 通道监听器（chat.ts 挂载） */
  private listeners: AskUserListeners | null = null;

  /** chat.ts 每个请求挂载 SSE 推送回调；传 null 解挂 */
  setListeners(listeners: AskUserListeners | null): void {
    this.listeners = listeners;
  }

  /** @deprecated 使用 setListeners；仅挂 onRequest */
  setListener(cb: ((req: AskUserQuestionEvent) => void) | null): void {
    if (cb) {
      this.setListeners({ onRequest: cb, onExpired: this.listeners?.onExpired });
    } else {
      this.setListeners(null);
    }
  }

  /** 清空所有进行中的提问（新会话 / 进程重启时调用） */
  resetSession(): void {
    for (const entry of this.pending.values()) {
      entry.onAbort?.();
      entry.resolve({ status: "cancelled", reason: "session reset" });
    }
    this.pending.clear();
  }

  /**
   * 发起一次提问：经 listener 把事件推到前端，挂起 Promise 等待回写或取消。
   * 由 SdkRunner 的 onUserDialog 回调调用。
   */
  ask(questions: AskQuestionItem[], opts: AskOptions = {}): Promise<AskUserResolution> {
    const listeners = this.listeners;
    if (!listeners?.onRequest) {
      return Promise.resolve({
        status: "cancelled",
        reason: "no interactive listener available (headless context)",
      });
    }

    const id = genId();
    const event: AskUserQuestionEvent = {
      id,
      ...(opts.toolUseId ? { toolUseId: opts.toolUseId } : {}),
      questions,
      createdAt: Date.now(),
    };

    const signal = opts.signal;

    return new Promise<AskUserResolution>((resolve) => {
      let settled = false;
      const finish = (r: AskUserResolution) => {
        if (settled) return;
        settled = true;
        if (onAbort && signal) signal.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        resolve(r);
      };

      let onAbort: (() => void) | null = null;
      if (signal) {
        onAbort = () => finish({ status: "cancelled", reason: "aborted (connection closed)" });
        if (signal.aborted) {
          finish({ status: "cancelled", reason: "aborted (connection closed)" });
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { resolve: finish, onAbort });

      try {
        listeners.onRequest(event);
      } catch (e) {
        finish({
          status: "cancelled",
          reason: `failed to dispatch ask_user_question: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    });
  }

  resolve(requestId: string, answers: AskUserAnswers): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    entry.resolve({ status: "answered", answers });
    return true;
  }

  cancel(requestId: string, reason = "cancelled by user"): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    entry.resolve({ status: "cancelled", reason });
    return true;
  }

  pendingIds(): string[] {
    return [...this.pending.keys()];
  }
}

/** 进程级单例 */
export const askUserQuestionManager = new AskUserQuestionManagerImpl();

export const ASK_USER_QUESTION_KIND = "permission_ask_user_question";
