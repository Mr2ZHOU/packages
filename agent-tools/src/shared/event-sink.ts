/**
 * event-sink — agent-tools 的 log.entry 事件注入点（logger 全收敛，design 决策 7）。
 *
 * 模块级 setEventSink(store | null)：宿主注入 ObservabilityStore 后，内部
 * warn 调用点改 emit `log.entry`（fire-and-forget + catch，同步上下文安全）；
 * 无 sink 时回退 console.warn（零回归：dev 控制台仍能看到 provider 加载失败）。
 */

import type { ObservabilityStore } from "@zero/agent-observability";

let sink: ObservabilityStore | null = null;

/** 注入事件 sink（传 null 恢复 console.warn 回退） */
export function setEventSink(store: ObservabilityStore | null): void {
  sink = store;
}

/**
 * 记录内部日志：有 sink 时 emit log.entry（fire-and-forget），否则 console.warn。
 * level 仅支持 warn/error（收敛自旧 ZeroLogger 的真实调用面）。
 */
export function logEntry(
  level: "warn" | "error",
  component: string,
  message: string,
  data?: Record<string, unknown>,
): void {
  if (!sink) {
    const fn = level === "error" ? console.error : console.warn;
    fn(`[${component}] ${message}`, data ?? "");
    return;
  }
  void sink
    .emit({
      eventId: crypto.randomUUID(),
      kind: "log.entry",
      at: new Date().toISOString(),
      correlation: {},
      payload: { level, component, message, data },
    })
    .catch(() => {
      /* 审计写入失败不阻塞业务路径 */
    });
}
