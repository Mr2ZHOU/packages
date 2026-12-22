/**
 * ptyStream — PtySession → AsyncIterable<PtyStreamEvent> 事件信封适配
 * （pty-executor tasks 4.1，对齐 transport stream handler 形状）。
 *
 * 事件判别联合：消费方在同一迭代内感知会话死亡（纯字符串流在 exit 后
 * 静默结束，分不清正常结束还是崩溃）。
 * - abort 信号联动 session.kill()
 * - 高水位策略可配（缺省不丢弃保序）
 */

import type { PtySession } from "@zero/agent-tools-core";

export type PtyStreamEvent =
  | { type: "data"; chunk: string }
  | { type: "exit"; info: { exitCode: number; signal?: string } }
  | { type: "error"; message: string };

export interface PtyStreamOptions {
  /** abort 信号：触发时 kill 会话并终止迭代 */
  signal?: AbortSignal;
  /**
   * 高水位丢弃策略：缓冲事件数超过该值时丢弃最旧事件（保最近输出）。
   * 缺省 undefined = 不丢弃保序（终端 UI 场景：xterm.js 消费快，无需丢弃）。
   */
  maxPending?: number;
}

export async function* ptyStream(session: PtySession, options: PtyStreamOptions = {}): AsyncGenerator<PtyStreamEvent> {
  const pending: PtyStreamEvent[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  let error: Error | null = null;

  const push = (ev: PtyStreamEvent) => {
    if (done) return;
    pending.push(ev);
    if (options.maxPending !== undefined && pending.length > options.maxPending) {
      // 丢最旧的 data 事件（exit/error 必须保留）
      const idx = pending.findIndex((e) => e.type === "data");
      if (idx >= 0) pending.splice(idx, 1);
    }
    wake?.();
    wake = null;
  };

  const unsubData = session.onData((chunk) => push({ type: "data", chunk }));
  const unsubExit = session.onExit((info) => push({ type: "exit", info }));

  const onAbort = () => {
    // abort → kill → exit 事件入流 → 迭代以 exit 终止（正常路径不抛错）。
    // 仅当 kill 后宽限期内仍无 exit（异常路径）才以 error 终止。
    void session.kill().then(() => {
      if (!done && session.exitInfo === undefined) {
        error = new Error("pty session kill did not produce exit event");
        wake?.();
        wake = null;
      }
    }).catch((err) => {
      if (!done) {
        error = err instanceof Error ? err : new Error(String(err));
        wake?.();
        wake = null;
      }
    });
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (!done) {
      if (pending.length > 0) {
        yield pending.shift()!;
        continue;
      }
      // exit 事件已消费 → 迭代终止
      if (session.exitInfo !== undefined && pending.length === 0) {
        done = true;
        break;
      }
      if (error) throw error;
      // 等待新事件
      await new Promise<void>((resolve) => {
        wake = resolve;
        // 竞态防护：挂起前再查一次（事件可能在 check 与挂起之间到达）
        if (pending.length > 0 || done) resolve();
      });
      if (error) throw error;
      if (session.exitInfo !== undefined && pending.length === 0) {
        done = true;
      }
    }
  } finally {
    unsubData();
    unsubExit();
    options.signal?.removeEventListener("abort", onAbort);
  }
}
