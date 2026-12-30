/**
 * 远端形态装配（host-dual-mode tasks 5.6，D1 远端后端）。
 *
 * proxy-agent 装配同一套 domain handlers（agent-host-core）：
 * - ProxyAgentServer 承载 HTTP invoke + WS stream/subscribe
 * - UnixProcessManager + NodePtyExecutor 跑在远端本机
 * - FileSecretStore 为凭据权威（代理端存储，桌面端不镜像）
 * - onShutdown → ProcessManager.killAll() → exited（退出清理对称）
 */

import { ProxyAgentServer, type ProxyServerHandlers } from "@zero/proxy-agent";
import { HostAssembly } from "@zero/agent-host-core";
import { builtinDomains } from "@zero/agent-host-core";
import type { ProcessManager, PtyExecutor } from "@zero/agent-tools-core";
import type { DomainHandlers, HostSecretStore } from "@zero/agent-host-core";

export interface RemoteHostDeps {
  process: ProcessManager;
  pty?: PtyExecutor;
  secrets?: HostSecretStore;
  domains?: DomainHandlers[];
  /** 优雅收尾额外动作（任务落盘等，在 killAll 之前执行） */
  onShutdownExtra?: (reason: string) => Promise<void>;
}

export interface RemoteHostOptions {
  bindAddress?: string;
  port?: number;
  idleTimeoutMs?: number;
  gracePeriodMs?: number;
}

export interface RemoteHostHandle {
  address: string;
  token: string;
  server: ProxyAgentServer;
  shutdown(reason?: string): Promise<void>;
}

/** 装配并启动远端能力宿主（跑在远端 Linux 上的 proxy-agent 进程内） */
export async function startRemoteHost(deps: RemoteHostDeps, options: RemoteHostOptions = {}): Promise<RemoteHostHandle> {
  const host = new HostAssembly();
  for (const d of builtinDomains(deps)) host.register(d);
  for (const domain of deps.domains ?? []) {
    if (host.listDomains().includes(domain.domain)) throw new Error(`Remote domain already registered: ${domain.domain}`);
    host.register(domain);
  }

  const handlers: ProxyServerHandlers = {
    onInvoke: async (params, signal) => {
      // invoke 信封：{ __route: { domain, action }, args }（HostAssembly.attachToProxy 约定）
      return hostInvoke(host, params, signal);
    },
    onStream: (params, signal) => hostStream(host, params, signal),
    onShutdown: async (reason) => {
      await deps.onShutdownExtra?.(reason);
      // 退出清理对称：远端 = onShutdown → killAll → exited
      await deps.process.killAll();
    },
  };

  const server = new ProxyAgentServer(
    {
      bindAddress: options.bindAddress ?? "127.0.0.1",
      ...(options.port !== undefined ? { port: options.port } : {}),
      ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
      ...(options.gracePeriodMs !== undefined ? { gracePeriodMs: options.gracePeriodMs } : {}),
    },
    handlers,
  );

  const { address, token } = await server.listen();
  return {
    address,
    token,
    server,
    shutdown: (reason?: string) => server.shutdown(reason),
  };
}

/** invoke 分派（复用 HostAssembly 的 __route 约定；经内部装配避免重复实现） */
async function hostInvoke(host: HostAssembly, params: unknown, signal?: AbortSignal): Promise<unknown> {
  const envelope = params as { __route?: { domain: string; action: string }; args?: unknown };
  const route = envelope.__route;
  if (!route?.domain || !route.action) {
    throw new Error("invalid invoke envelope: missing __route { domain, action }");
  }
  // HostAssembly 未直接暴露 invoke 分派，这里经 attachToProxy 的单 handler 语义复用：
  // 装配到内存 server 桩再调用（保持单一分派实现）。
  let handler: ((p: unknown, s?: AbortSignal) => Promise<unknown>) | undefined;
  host.attachToProxy({ onInvoke: (h) => { handler = h; } });
  if (!handler) throw new Error("no invoke handlers registered");
  return handler(params, signal);
}

/** stream 分派（复用 HostAssembly.attachToProxy 的 stream handler）。
 * ProxyAgentServer 的 StreamHandlerFn 传完整 request（{ requestId, domain,
 * action, params }，对齐 agent-transport TransportServer 契约）——attachToProxy
 * 的 stream 信封约定是 { domain, action, args }：这里拆包对齐。
 * 真机 E2E 6.3 实证：proxy-agent 曾只传 params 丢路由字段（已修）。 */
function hostStream(host: HostAssembly, request: { domain: string; action: string; params: unknown }, signal: AbortSignal): AsyncIterable<unknown> {
  const envelope = { domain: request.domain, action: request.action, args: request.params };
  let handler: ((p: unknown, s: AbortSignal) => AsyncIterable<unknown>) | undefined;
  host.attachToProxy({ onStream: (h) => { handler = h; } });
  if (!handler) throw new Error("no stream handlers registered");
  return handler(envelope, signal);
}
