/**
 * Electron IPC 传输适配器 — transport-contract 三原语的 IPC 实现。
 *
 * - invoke:  ipcRenderer.invoke / ipcMain.handle，requestId 信封透传
 * - stream:  MessagePort 独占通道，五态事件映射为 port 消息序列
 * - subscribe: ipcRenderer.on / main.sendToRenderers 广播
 * - cancel:  AbortSignal → abort 控制消息 → 服务端终止流
 *
 * 适配器面向 fake-ipc.ts 定义的最小接口编程；真实 Electron 对象满足相同形状。
 *
 * 多窗口语义（host-app-platform-impl 任务 3.1，spec host-multi-window）：
 * - invoke：ipcMain.handle 是 app 级——任意窗口可调，天然多窗。
 * - stream：per-request MessagePort 回给发起请求的那个 renderer，路由天然正确。
 * - broadcast：sendToRenderers 全窗广播——事件 payload MUST 携带 rootId 标签，
 *   客户端按本窗绑定的 root 过滤非本窗事件；main 侧不感知窗口分组
 *   （windowId → rootIds 映射归宿主层）。远程形态（WS channel）遵循同一标签约定。
 */

import type {
  TransportChannel,
  TransportResponse,
  TransportEvent,
  StreamEvent,
  StreamHandle,
  TransportError,
} from "@zero/transport-contract";
import { TransportErrorCode } from "@zero/transport-contract";
import type {
  FakeIpcRendererLike,
  FakeIpcMainLike,
  FakeMessagePortLike,
} from "./fake-ipc.js";

// ── channel 命名与信封 ──

export function invokeChannel(domain: string, action: string): string {
  return `${domain}:${action}:__invoke__`;
}

export function streamChannel(domain: string, action: string): string {
  return `${domain}:${action}:__stream__`;
}

export function subscribeChannel(domain: string, action: string): string {
  return `${domain}:${action}`;
}

interface InvokeEnvelope {
  requestId: string;
  params: unknown;
}

type ServerInvokeResult =
  | { ok: true; requestId: string; data: unknown }
  | { ok: false; requestId: string; error: TransportError };

function publicError(error: unknown): TransportError {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const known = Object.values(TransportErrorCode).find(value => value === code);
  return { code: known ?? TransportErrorCode.INTERNAL, message: error instanceof Error ? error.message : String(error) };
}

// ── Server 侧（Electron Main）──

import type { InvokeHandlerFn, StreamHandlerFn } from "@zero/transport-contract";
export type { InvokeHandlerFn, StreamHandlerFn } from "@zero/transport-contract";

export interface IpcTransportServerOptions {
  main: FakeIpcMainLike;
  /** 桩/宿主提供：创建 port pair 并把 renderer 侧 port 传回 client */
  createPortPair(): [FakeMessagePortLike, FakeMessagePortLike];
  /** 桩/宿主提供：把 renderer port 发回 client（Electron: event.sender.postMessage） */
  sendPortToRenderer(channel: string, message: unknown, port: FakeMessagePortLike): void;
}

export class IpcTransportServer {
  private readonly invokeHandlers = new Map<string, InvokeHandlerFn>();
  private readonly streamHandlers = new Map<string, StreamHandlerFn>();
  private readonly registeredChannels = new Set<string>();
  private readonly activeStreams = new Map<string, AbortController>();

  constructor(private readonly opts: IpcTransportServerOptions) {}

  registerInvokeHandler(domain: string, action: string, handler: InvokeHandlerFn): void {
    this.invokeHandlers.set(`${domain}:${action}`, handler);
    this.registeredChannels.add(invokeChannel(domain, action));
    this.opts.main.handle(invokeChannel(domain, action), async (raw) => {
      const envelope = raw as InvokeEnvelope;
      const requestId = envelope.requestId;
      try {
        const data = await this.invokeHandlers.get(`${domain}:${action}`)!(envelope.params);
        return { ok: true, requestId, data } satisfies ServerInvokeResult;
      } catch (error) {
        return {
          ok: false,
          requestId,
          error: publicError(error),
        } satisfies ServerInvokeResult;
      }
    });
  }

  registerStreamHandler(domain: string, action: string, handler: StreamHandlerFn): void {
    this.streamHandlers.set(`${domain}:${action}`, handler);
    this.registeredChannels.add(streamChannel(domain, action));
    this.opts.main.handle(streamChannel(domain, action), async (raw) => {
      // 桩把 renderer.postMessage 的 message 包在 { __postMessage, message, ports }
      // 里（fake-ipc.ts 桩语义）；真实 Electron postMessage 无此包装。
      // __postMessage 标记在包装层；业务载荷（requestId/params）在 message 内。
      const rawEnvelope = raw as {
        __postMessage?: boolean;
        message?: InvokeEnvelope;
        requestId?: string;
        params?: unknown;
      };
      if (!rawEnvelope.__postMessage) {
        return { ok: false, requestId: String(rawEnvelope.requestId ?? ""), error: { code: "INVALID_REQUEST", message: "stream requires MessagePort transfer" } };
      }
      const envelope = (rawEnvelope.message ?? {}) as InvokeEnvelope;
      const requestId = envelope.requestId;
      if (typeof requestId !== "string" || !requestId || this.activeStreams.has(requestId)) throw new Error("Invalid or duplicate stream request ID");
      const [serverPort, clientPort] = this.opts.createPortPair();
      const controller = new AbortController();
      this.activeStreams.set(requestId, controller);

      // 把 client port 发回 renderer（transfer）
      try {
        this.opts.sendPortToRenderer(streamChannel(domain, action), { requestId }, clientPort);
      } catch (error) {
        this.activeStreams.delete(requestId);
        controller.abort();
        serverPort.close();
        clientPort.close();
        throw error;
      }

      // 服务端泵：handler 事件 → serverPort。
      // 延迟一拍启动：确保客户端先完成 port 挂接（await portPromise 续延）
      // 再收到 start 事件，避免桩/真实环境中首事件早于 onmessage 注册而丢失。
      setTimeout(() => {
        serverPort.postMessage({ type: "start", requestId, streamId: requestId } satisfies StreamEvent);
        void (async () => {
          try {
            for await (const chunk of handler(envelope.params, controller.signal)) {
              if (controller.signal.aborted) break;
              serverPort.postMessage({ type: "data", requestId, streamId: requestId, payload: chunk } satisfies StreamEvent);
            }
            if (!controller.signal.aborted) {
              serverPort.postMessage({ type: "end", requestId, streamId: requestId } satisfies StreamEvent);
            }
          } catch (error) {
            if (!controller.signal.aborted) {
              serverPort.postMessage({
                type: "error",
                requestId,
                streamId: requestId,
                error: publicError(error),
              } satisfies StreamEvent);
            }
          } finally {
            this.activeStreams.delete(requestId);
            serverPort.close();
          }
        })();
      }, 0);

      // abort 控制消息：客户端在 clientPort 上 postMessage → 投递到对端 serverPort
      serverPort.onmessage = (message) => {
        const msg = message as { type?: string };
        if (msg?.type === "abort" || msg?.type === "__peer_closed__") controller.abort();
      };

      return { ok: true, requestId, data: null };
    });
  }

  /**
   * 全窗广播（subscribe 原语）。
   * 多窗口约定：payload 应携带 rootId 标签（如 workspace watch 变更事件），
   * 客户端按本窗绑定的 root 过滤；本方法不做窗口级路由（main 不感知分组）。
   */
  broadcast(domain: string, action: string, event: unknown): void {
    const payload: TransportEvent = { channel: subscribeChannel(domain, action), payload: event, ts: Date.now() };
    this.opts.main.sendToRenderers(subscribeChannel(domain, action), payload);
  }

  /** 优雅关闭：终止所有活跃流 */
  async close(): Promise<void> {
    for (const controller of this.activeStreams.values()) controller.abort();
    this.activeStreams.clear();
    for (const channel of this.registeredChannels) this.opts.main.removeHandler(channel);
    this.registeredChannels.clear();
    this.invokeHandlers.clear();
    this.streamHandlers.clear();
  }
}

// ── Client 侧（Electron Renderer）──

export interface IpcTransportClientOptions {
  renderer: FakeIpcRendererLike;
  /** 桩/宿主提供：接收 server transfer 回来的 client port */
  onPortReceived(handler: (channel: string, port: FakeMessagePortLike, requestId?: string) => void): void;
}

export class IpcTransportClient implements TransportChannel {
  readonly kind = "ipc" as const;
  private readonly pendingStreams = new Map<string, (port: FakeMessagePortLike) => void>();
  private readonly pendingChannels = new Map<string, string>();

  constructor(private readonly opts: IpcTransportClientOptions) {
    this.opts.onPortReceived((channel, port, requestId) => {
      const pending = requestId ?? this.pendingRequestOrder.find(id => this.pendingChannels.get(id) === channel);
      if (pending) {
        const resolve = this.pendingStreams.get(pending);
        if (resolve && this.pendingChannels.get(pending) === channel) {
          this.pendingStreams.delete(pending);
          this.pendingChannels.delete(pending);
          const index = this.pendingRequestOrder.indexOf(pending);
          if (index >= 0) this.pendingRequestOrder.splice(index, 1);
          resolve(port);
          return;
        }
      }
      port.close();
    });
  }

  private readonly pendingRequestOrder: string[] = [];

  async invoke<T = unknown>(domain: string, action: string, params?: unknown, opts?: { signal?: AbortSignal }): Promise<TransportResponse<T>> {
    const requestId = crypto.randomUUID();
    const channel = invokeChannel(domain, action);
    const run = this.opts.renderer.invoke(channel, { requestId, params } satisfies InvokeEnvelope) as Promise<ServerInvokeResult>;
    const abortPromise = new Promise<ServerInvokeResult>((resolve) => {
      opts?.signal?.addEventListener("abort", () => resolve({ ok: false, requestId, error: { code: TransportErrorCode.CANCELLED, message: "invoke cancelled" } }), { once: true });
    });
    const result = await Promise.race([run, ...(opts?.signal ? [abortPromise] : [])]);
    return result.ok ? { ok: true, requestId, data: result.data as T } : { ok: false, requestId, error: result.error };
  }

  async stream<T = unknown>(domain: string, action: string, params?: unknown, opts?: { signal?: AbortSignal }): Promise<AsyncIterable<StreamEvent<T>> & StreamHandle> {
    const requestId = crypto.randomUUID();
    const channel = streamChannel(domain, action);
    const portPromise = new Promise<FakeMessagePortLike>((resolve) => {
      this.pendingStreams.set(requestId, resolve);
      this.pendingChannels.set(requestId, channel);
      this.pendingRequestOrder.push(requestId);
    });
    // 发起流请求（携带 transfer 的占位；桩中 server 会创建 pair 并回传 client port）
    void this.opts.renderer.postMessage(channel, { requestId, params });
    const port = await portPromise;

    const controller = new AbortController();
    const events: StreamEvent<T>[] = [];
    let notify: (() => void) | null = null;
    let done = false;

    // 【onMessage 显式注册】（2026-10-10 实证）：port.onmessage 属性赋值在
    // Electron contextBridge 下失效——preload 返回的 port 对象到 renderer 是
    // 代理，属性赋值不写回 preload 侧，消息永远收不到（stream 挂起无事件）。
    // onMessage(cb) 是 port 上的【函数调用】，跨 contextBridge 可行。
    port.onMessage((message) => {
      const raw = message as { type?: string };
      if (raw?.type === "__peer_closed__") {
        done = true;
        notify?.();
        return;
      }
      const typed = message as StreamEvent<T>;
      events.push(typed);
      if (typed.type === "end" || typed.type === "error" || typed.type === "abort") {
        done = true;
      }
      notify?.();
    });

    const abortListener = () => {
      if (!port.closed) {
        port.postMessage({ type: "abort" });
        port.close();
      }
      done = true;
      notify?.();
    };
    opts?.signal?.addEventListener("abort", abortListener, { once: true });
    if (opts?.signal?.aborted) abortListener();

    const iterable: AsyncIterable<StreamEvent<T>> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<StreamEvent<T>>> {
            if (events.length > 0) {
              return Promise.resolve({ value: events.shift()!, done: false });
            }
            if (done) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => {
              notify = () => {
                notify = null;
                if (events.length > 0) {
                  resolve({ value: events.shift()!, done: false });
                } else if (done) {
                  resolve({ value: undefined, done: true });
                }
              };
            });
          },
        };
      },
    };

    return Object.assign(iterable, {
      streamId: requestId,
      cancel: () => {
        abortListener();
        controller.abort();
      },
    });
  }

  subscribe<T = unknown>(channel: string, handler: (ev: TransportEvent<T>) => void, opts?: { signal?: AbortSignal }): () => void {
    const listener = (payload: unknown) => handler(payload as TransportEvent<T>);
    const unsubscribe = this.opts.renderer.on(channel, listener);
    if (opts?.signal) {
      const onAbort = () => unsubscribe();
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    return unsubscribe;
  }
}
