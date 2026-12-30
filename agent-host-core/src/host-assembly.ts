/**
 * 能力宿主装配层（host-dual-mode D1）。
 *
 * domain handlers 注册表可装配到两个后端：
 * - 本机：Electron Main + IpcTransportServer（agent-transport-ipc）
 * - 远端：proxy-agent + ProxyAgentServer（HTTP invoke + WS stream）
 *
 * 硬约束：本包及所有 domain 实现禁止 import electron；
 * Electron 专属能力（safeStorage、keychain、webview）只在本机后端装配。
 */

import type { InvokeHandlerFn, StreamHandlerFn, DomainHandlers, ServerRegistrar, RequestContext } from "@zero/transport-contract";
export type { DomainHandlers, ServerRegistrar } from "@zero/transport-contract";

/**
 * 能力宿主装配器：注册 domain handlers，然后装配到目标后端。
 *
 * 用法（本机）：
 *   const host = new HostAssembly();
 *   host.register({ domain: "terminal", invokes: { create: ... }, streams: { data: ... } });
 *   host.attachToIpc(ipcServer);
 *
 * 用法（远端）：
 *   host.attachToProxy(server, { invokeParamKey: "route" });  // 见 ProxyServerAdapter
 */
export class HostAssembly {
  private readonly domains = new Map<string, DomainHandlers>();

  /** 注册 domain handlers；同 domain 重复注册覆盖（对齐 MediaServiceRegistry 语义） */
  register(handlers: DomainHandlers): this {
    this.domains.set(handlers.domain, handlers);
    return this;
  }

  /** 已注册 domain 名列表 */
  listDomains(): string[] {
    return [...this.domains.keys()];
  }

  /** 装配到 IPC 服务端（本机形态）：逐 domain/action 注册 */
  attachToIpc(server: ServerRegistrar): void {
    for (const d of this.domains.values()) {
      for (const [action, handler] of Object.entries(d.invokes ?? {})) {
        server.registerInvokeHandler(d.domain, action, handler);
      }
      for (const [action, handler] of Object.entries(d.streams ?? {})) {
        server.registerStreamHandler(d.domain, action, handler);
      }
    }
  }

  /**
   * 装配到 proxy-agent（远端形态）。
   *
   * ProxyAgentServer 的 onInvoke 是单 handler（HTTP body 的 params 即业务参数，
   * 无 domain/action 字段），因此远端 invoke 约定 params 形状为
   * `{ __route: { domain, action }, ...args }`——适配器拆包后分派。
   * WS stream 协议原生带 domain/action，直接透传。
   */
  attachToProxy(server: {
    onInvoke?: (handler: (params: unknown, signal?: AbortSignal) => Promise<unknown>) => void;
    onStream?: (handler: (params: unknown, signal: AbortSignal) => AsyncIterable<unknown>) => void;
  }): void {
    const invokeRoutes = new Map<string, InvokeHandlerFn>();
    const streamRoutes = new Map<string, StreamHandlerFn>();
    for (const d of this.domains.values()) {
      for (const [action, handler] of Object.entries(d.invokes ?? {})) {
        invokeRoutes.set(`${d.domain}:${action}`, handler);
      }
      for (const [action, handler] of Object.entries(d.streams ?? {})) {
        streamRoutes.set(`${d.domain}:${action}`, handler);
      }
    }

    server.onInvoke?.(async (params, signal) => {
      const envelope = params as { __route?: { domain: string; action: string }; args?: unknown };
      const route = envelope.__route;
      if (!route?.domain || !route.action) {
        throw new Error("invalid invoke envelope: missing __route { domain, action }");
      }
      const handler = invokeRoutes.get(`${route.domain}:${route.action}`);
      if (!handler) {
        throw new Error(`no invoke handler for ${route.domain}:${route.action}`);
      }
      const context: RequestContext | undefined = signal
        ? { requestId: "", clientId: "proxy", signal }
        : undefined;
      return handler(envelope.args, context);
    });

    server.onStream?.((params, signal) => {
      const envelope = params as { domain?: string; action?: string; args?: unknown };
      const handler = envelope.domain && envelope.action
        ? streamRoutes.get(`${envelope.domain}:${envelope.action}`)
        : undefined;
      if (!handler) {
        throw new Error(`no stream handler for ${envelope.domain}:${envelope.action}`);
      }
      return handler(envelope.args, signal);
    });
  }
}
