/**
 * 内置 domain handlers 首批（host-dual-mode tasks 2.2）。
 *
 * 三个透传 domain：process / terminal / secrets——handler 只做
 * 「契约调用 → 结果返回」，业务逻辑在注入的平台实现里
 * （ProcessManager / PtyExecutor / SecretStore），装配层零业务。
 *
 * 依赖注入而非 import 实现：本包不知道具体后端（ConPTY / node-pty /
 * FileSecretStore），由宿主装配时传入。
 */

import type { ProcessManager, PtyExecutor, PtySession } from "@zero/agent-tools-core";
import { ptyStream } from "@zero/agent-transport";
import type { DomainHandlers } from "./host-assembly.js";
import type { PlatformContext } from "./platform-context.js";

/** SecretStore 最小面（agent-secrets 契约子集，避免本包依赖 agent-secrets） */
export interface HostSecretStore {
  get(ref: { key: string; scope?: string; qualifier?: string }):
    Promise<string | { value: string; updatedAt?: string; expiresAt?: string } | null>;
}

/** 装配内置 domain 所需的平台实现集合 */
export interface BuiltinDomainDeps {
  process?: ProcessManager;
  pty?: PtyExecutor;
  secrets?: HostSecretStore;
}

/** process domain：spawn / kill / killAll / list 透传 */
export function processDomain(pm: ProcessManager): DomainHandlers {
  return {
    domain: "process",
    invokes: {
      spawn: (params) => pm.spawn(params as Parameters<ProcessManager["spawn"]>[0]),
      get: (params) => Promise.resolve(pm.get((params as { id: string }).id) ?? null),
      list: () => Promise.resolve(pm.list()),
      kill: (params) => {
        const p = params as { id: string; signal?: NodeJS.Signals };
        return pm.kill(p.id, p.signal);
      },
      killAll: () => pm.killAll(),
    },
  };
}

/** terminal domain：create/get/list invoke + data stream（ptyStream 事件信封） */
export function terminalDomain(pty: PtyExecutor): DomainHandlers {
  const getSession = (terminalId: string): Promise<PtySession | null> => pty.get(terminalId);
  return {
    domain: "terminal",
    invokes: {
      create: (params) => pty.create(params as never),
      get: (params) => pty.get((params as { terminalId: string }).terminalId),
      list: () => pty.list(),
      replay: (params) => {
        const p = params as { terminalId: string; sinceByte?: number };
        return pty.replay(p.terminalId, p.sinceByte);
      },
      write: async (params) => {
        const p = params as { terminalId: string; data: string };
        (await getSession(p.terminalId))?.write(p.data);
        return null;
      },
      resize: async (params) => {
        const p = params as { terminalId: string; cols: number; rows: number };
        (await getSession(p.terminalId))?.resize(p.cols, p.rows);
        return null;
      },
      kill: async (params) => {
        const p = params as { terminalId: string };
        await (await getSession(p.terminalId))?.kill();
        return null;
      },
      dispose: async (params) => {
        const p = params as { terminalId: string };
        await (await getSession(p.terminalId))?.dispose();
        return null;
      },
    },
    streams: {
      /** params: { terminalId } → PtyStreamEvent 事件信封流 */
      data: (params, signal) => {
        const p = params as { terminalId: string };
        return (async function* () {
          const session = await getSession(p.terminalId);
          if (!session) throw new Error(`terminal not found: ${p.terminalId}`);
          yield* ptyStream(session, { signal });
        })();
      },
    },
  };
}

/** secrets domain：get 透传（keyRef 解析在代理端，桌面端不镜像明文） */
export function secretsDomain(store: HostSecretStore): DomainHandlers {
  return {
    domain: "secrets",
    invokes: {
      get: (params) => {
        const p = params as { key: string; scope?: string; qualifier?: string };
        return store.get({ key: p.key, ...(p.scope !== undefined ? { scope: p.scope } : {}), ...(p.qualifier !== undefined ? { qualifier: p.qualifier } : {}) });
      },
    },
  };
}

/** 一次性装配全部内置 domain（缺省跳过未注入的实现） */
export function builtinDomains(deps: BuiltinDomainDeps): DomainHandlers[] {
  const out: DomainHandlers[] = [];
  if (deps.process) out.push(processDomain(deps.process));
  if (deps.pty) out.push(terminalDomain(deps.pty));
  if (deps.secrets) out.push(secretsDomain(deps.secrets));
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// PlatformContext 装配（host-app-platform-impl 任务 2.2）
// ─────────────────────────────────────────────────────────────────────────────

/** file domain 最小面（结构兼容 WorkspaceService 的文件原语，避免依赖产品包） */
export interface HostFileStore {
  list(rootId: string): Promise<Array<{ path: string; kind: string }>>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
}

/** file domain：list/read/write invoke + watch stream（远程 Workspace/Document 承接缝） */
export function fileDomain(files: HostFileStore): DomainHandlers {
  return {
    domain: "file",
    invokes: {
      list: (params) => files.list((params as { rootId: string }).rootId),
      read: (params) => files.read((params as { path: string }).path),
      write: (params) => {
        const p = params as { path: string; content: string };
        return files.write(p.path, p.content);
      },
    },
    streams: {
      /** params: { rootId } → 文件变更事件流（消费方注入 watch 源） */
      watch: (params, signal) => {
        const p = params as { rootId: string };
        return (async function* () {
          // watch 源由 HostFileStore 扩展面提供（缺省：无变更即空流挂起至 abort）
          const store = files as HostFileStore & {
            watch?: (rootId: string, signal: AbortSignal) => AsyncIterable<unknown>;
          };
          if (typeof store.watch === "function") {
            yield* store.watch(p.rootId, signal);
          } else {
            await new Promise<never>((_, reject) => {
              signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
        })();
      },
    },
  };
}

/**
 * 从 PlatformContext 装配平台四域（file/terminal/process/secrets）。
 * 共享代码、每壳独立实例（数据隔离裁决：ctx 内 store 实例不跨产品共享）。
 */
export function builtinDomainsFromContext(ctx: PlatformContext): DomainHandlers[] {
  const out: DomainHandlers[] = [];
  if (ctx.processes) out.push(processDomain(ctx.processes));
  if (ctx.pty) out.push(terminalDomain(ctx.pty));
  if (ctx.secrets) out.push(secretsDomain(ctx.secrets));
  return out;
}
