/**
 * Node 测试桩：模拟 Electron ipcRenderer / ipcMain / MessagePort 的消息语义。
 *
 * 适配器代码面向本文件定义的最小接口编程（结构化类型），真实 Electron
 * 环境满足相同形状即可直接替换。桩在同进程内直通消息，只保证语义不保证时序。
 */

export interface FakeMessage {
  channel: string;
  payload: unknown;
  ports?: FakeMessagePortLike[];
}

/** ipcMain.handle 的 handler 形态 */
export type InvokeHandler = (payload: unknown) => Promise<unknown>;

export interface FakeIpcMainLike {
  handle(channel: string, handler: InvokeHandler): void;
  removeHandler(channel: string): void;
  /** 桩专用：向所有订阅的 renderer 广播 */
  sendToRenderers(channel: string, payload: unknown): void;
}

export interface FakeIpcRendererLike {
  invoke(channel: string, payload: unknown): Promise<unknown>;
  on(channel: string, listener: (payload: unknown) => void): () => void;
  /** Electron: postMessage(channel, message, [transfer]) */
  postMessage(channel: string, message: unknown, transfer?: FakeMessagePortLike[]): void;
}

export interface FakeMessagePortLike {
  postMessage(message: unknown): void;
  onmessage: ((message: unknown) => void) | null;
  close(): void;
  readonly closed: boolean;
  /** 对端 port（桩内直通） */
  readonly peer: FakeMessagePortLike;
  /**
   * 显式回调注册（跨 contextBridge 可行；2026-10-10 实证）。
   * onmessage 属性赋值在 Electron contextBridge 下失效——preload 返回的对象
   * 到 renderer 是代理，属性赋值不写回 preload 侧。消费方（IpcTransportClient）
   * 必须用本方法注册监听；实现方（preload adaptPort）用它挂原生监听。
   * 桩实现：与 onmessage 属性等价（两者任一注册即可，先注册者生效）。
   */
  onMessage(handler: (message: unknown) => void): void;
}

export interface FakeIpcPair {
  main: FakeIpcMainLike;
  renderer: FakeIpcRendererLike;
  /** 桩专用：创建一对互通的 MessagePort */
  createPortPair(): [FakeMessagePortLike, FakeMessagePortLike];
}

export function createFakeIpcPair(): FakeIpcPair {
  const invokeHandlers = new Map<string, InvokeHandler>();
  const rendererListeners = new Map<string, Set<(payload: unknown) => void>>();

  const main: FakeIpcMainLike = {
    handle(channel, handler) {
      invokeHandlers.set(channel, handler);
    },
    removeHandler(channel) {
      invokeHandlers.delete(channel);
    },
    sendToRenderers(channel, payload) {
      rendererListeners.get(channel)?.forEach((listener) => listener(payload));
    },
  };

  const renderer: FakeIpcRendererLike = {
    async invoke(channel, payload) {
      const handler = invokeHandlers.get(channel);
      if (!handler) throw new Error(`No handler registered for '${channel}'`);
      return handler(payload);
    },
    on(channel, listener) {
      let set = rendererListeners.get(channel);
      if (!set) {
        set = new Set();
        rendererListeners.set(channel, set);
      }
      set.add(listener);
      return () => set!.delete(listener);
    },
    postMessage(channel, message, transfer) {
      // 桩语义：renderer → main 的 postMessage 路由到 invoke handler（携带 ports）
      const handler = invokeHandlers.get(channel);
      if (!handler) throw new Error(`No handler registered for '${channel}'`);
      void handler({ __postMessage: true, message, ports: transfer ?? [] });
    },
  };

  function createPortPair(): [FakeMessagePortLike, FakeMessagePortLike] {
    let a: FakeMessagePortLike;
    let b: FakeMessagePortLike;
    // 消息投递：postMessage → 对端的 messageHandler（onMessage 注册）或
    // 对端的 onmessage 属性（兼容）。handler 注册表在闭包外，pair 两端共享。
    const handlers = new Map<FakeMessagePortLike, (message: unknown) => void | null>();
    const makePort = (getPeer: () => FakeMessagePortLike, markClosed: () => void): FakeMessagePortLike => {
      let closed = false;
      const port: FakeMessagePortLike = {
        postMessage(message) {
          if (closed) throw new Error("port is closed");
          // 直通对端（异步微任务，模拟跨进程边界）：优先对端 onMessage 注册，
          // 回退对端 onmessage 属性（桩/旧消费方兼容）
          const peer = getPeer();
          const h = handlers.get(peer);
          Promise.resolve().then(() => {
            if (h) h(message);
            else peer.onmessage?.(message);
          });
        },
        onmessage: null,
        onMessage(handler) {
          handlers.set(port, handler);
        },
        close() {
          if (closed) return;
          closed = true;
          markClosed();
        },
        get closed() {
          return closed;
        },
        get peer() {
          return getPeer();
        },
      };
      return port;
    };
    let closedA = false;
    let closedB = false;
    a = makePort(() => b, () => { closedA = true; });
    b = makePort(() => a, () => { closedB = true; });
    // 对端 close 通知：一方 close 时另一方收到 {type:"__peer_closed__"}
    const origCloseA = a.close.bind(a);
    a.close = () => { origCloseA(); if (!closedB) b.onmessage?.({ type: "__peer_closed__" }); };
    const origCloseB = b.close.bind(b);
    b.close = () => { origCloseB(); if (!closedA) a.onmessage?.({ type: "__peer_closed__" }); };
    return [a, b];
  }

  return { main, renderer, createPortPair };
}
