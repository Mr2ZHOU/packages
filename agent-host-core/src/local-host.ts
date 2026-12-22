/**
 * 本机形态装配入口（host-dual-mode tasks 4.1 + host-app-platform-impl 任务 3.3）。
 *
 * Electron Main 装配示例（本包不 import electron——宿主侧代码示例）：
 *
 *   import { app } from "electron";
 *   import { IpcTransportServer } from "@zero/agent-transport-ipc";
 *   import { HostAssembly, builtinDomainsFromContext, buildPlatformContext } from "@zero/agent-host-core";
 *   import { UnixProcessManager } from "@zero/agent-tools-unix"; // 或 Windows
 *
 *   // ── 单实例锁（数据完整性约束，host-app-platform-impl spec）──
 *   // 双进程 = 两个 PlatformContext 指向同一 dataRoot = secrets 竞态回归。
 *   // 产品构建必开；dev 模式可关（锁开关随构建模式）。
 *   const gotLock = app.requestSingleInstanceLock();
 *   if (!gotLock) { app.quit(); } else {
 *     app.on("second-instance", () => {
 *       // 聚焦已有窗口；如需新窗在已有进程内创建（锁进程不锁窗口）
 *     });
 *   }
 *
 *   const ctx = buildPlatformContext({ dataRoot: "~/.code-studio" }); // 或 ~/.zero
 *   const host = new HostAssembly();
 *   for (const d of builtinDomainsFromContext(ctx)) host.register(d);
 *   host.attachToIpc(new IpcTransportServer({ main: ipcMain, ... }));
 *
 *   // 退出兜底（契约「退出清理两形态对称」）
 *   app.on("will-quit", async (event) => {
 *     event.preventDefault();
 *     await ctx.processes.killAll();   // best-effort
 *     await ptyDisposeAll();           // PTY 会话清理
 *     app.exit(0);
 *   });
 *
 * 本文件提供装配函数与退出编排的可测试核心（不依赖 electron）。
 */

import type { ProcessManager, PtyExecutor } from "@zero/agent-tools-core";
import { HostAssembly } from "./host-assembly.js";
import { builtinDomains } from "./builtin-domains.js";
import type { HostSecretStore } from "./builtin-domains.js";

export interface LocalHostDeps {
  process: ProcessManager;
  pty?: PtyExecutor;
  secrets?: HostSecretStore;
}

/** 装配本机形态 HostAssembly（domain handlers 注册 + 平台实现注入） */
export function assembleLocalHost(deps: LocalHostDeps): HostAssembly {
  const host = new HostAssembly();
  for (const d of builtinDomains(deps)) host.register(d);
  return host;
}

/** 退出清理编排：killAll + PTY 清理，best-effort（单点失败不阻塞退出） */
export async function localExitCleanup(deps: LocalHostDeps): Promise<void> {
  const tasks: Array<Promise<void>> = [deps.process.killAll()];
  if (deps.pty) {
    tasks.push((async () => {
      const sessions = await deps.pty!.list();
      await Promise.allSettled(
        sessions.map(async (s) => {
          const session = await deps.pty!.get(s.terminalId);
          await session?.dispose();
        }),
      );
    })());
  }
  await Promise.allSettled(tasks);
}
