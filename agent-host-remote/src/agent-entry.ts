/**
 * agent-entry.ts — 远端 bundle 专属入口（agent-host-remote-packaging D2）。
 *
 * esbuild 打成 CJS 单文件（bundle/agent.cjs），由部署器上传到远端
 * ~/.agent-proxy/bundle/ 后经 `current/node/bin/node bundle/agent.cjs` 启动。
 *
 * 装配链（host-dual-mode design D11）：
 * ① argv 解析 → ② remoteDir 推导（argv[1] resolve，不硬编码）
 * → ③ modulePath 探测（current 优先 → node_modules 兜底 → 诚实降级）
 * → ④ deps 装配 → ⑤ startRemoteHost → ⑥ printReady + writeSessionFile
 * → ⑦ SIGINT/SIGTERM 优雅退出链。
 *
 * 硬约束：直接 import "./remote-host.js" 绕过包根（index.ts 同时导出
 * deployer 会把 ssh2 拖进 bundle）；本文件禁止 import ssh2。
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { UnixProcessManager } from "@zero/agent-tools-unix";
import { NodePtyExecutor } from "@zero/agent-tools-unix/pty";
// 子路径导入：包根导出面含 import-cli（top-level await，CJS bundle 不兼容），
// entry 只需 FileSecretStore——经 ./file-store 子路径收窄 bundle 面
import { FileSecretStore } from "@zero/agent-secrets/file-store";
import { printReady, writeSessionFile, removeSessionFile } from "@zero/proxy-agent";
import { startRemoteHost } from "./remote-host.js";

/** entry argv 解析结果（与 proxy-agent cli.ts 同旗标） */
export interface EntryArgs {
  bind?: string;
  port?: number;
  idleTimeoutMs?: number;
  gracePeriodMs?: number;
}

/** 解析 entry argv（纯函数，smoke 可测） */
export function parseEntryArgs(argv: string[]): EntryArgs {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const args: EntryArgs = {};
  const bind = value("--bind");
  if (bind !== undefined) args.bind = bind;
  const port = value("--port");
  if (port !== undefined) args.port = Number(port);
  const idle = value("--idle-ms");
  if (idle !== undefined) args.idleTimeoutMs = Number(idle);
  const grace = value("--grace-ms");
  if (grace !== undefined) args.gracePeriodMs = Number(grace);
  return args;
}

/**
 * 推导部署根目录（~/.agent-proxy）。
 * deployer 启动命令 `cd ${dir} && setsid nohup ... node bundle/agent.cjs` 中
 * argv[1] 可能是相对路径——必须 resolve（借 cwd 解析回绝对路径）。
 * bundle 位于 <remoteDir>/bundle/agent.cjs → 上级即 remoteDir。
 */
export function resolveRemoteDir(argv1: string | undefined, cwd: string): string {
  if (!argv1) throw new Error("agent-entry requires argv[1] (bundle script path)");
  const bundlePath = resolve(cwd, dirname(argv1)); // <remoteDir>/bundle
  return dirname(bundlePath); // <remoteDir>
}

/**
 * node-pty modulePath 探测（纯函数，smoke 可测）。
 * 探测序：runtimes/current/node_modules/node-pty（完整运行时，node-pty 与
 * 运行时 node 版本绑定）→ node_modules/node-pty（node-pty-only 小包）
 * → 两者皆无返回 null（NodePtyExecutor 传空 → bare require → 诚实降级）。
 */
export function resolvePtyModulePath(remoteDir: string, exists: (p: string) => boolean = existsSync): string | null {
  const candidates = [
    join(remoteDir, "runtimes", "current", "node_modules", "node-pty"),
    join(remoteDir, "node_modules", "node-pty"),
  ];
  return candidates.find((p) => exists(p)) ?? null;
}

// ── main（副作用装配，真机 E2E 覆盖）──

void (async function main(): Promise<void> {
  const args = parseEntryArgs(process.argv.slice(2));
  const remoteDir = resolveRemoteDir(process.argv[1], process.cwd());

  // ③ modulePath 探测：current 优先 → 小包兜底 → 诚实降级
  const ptyPath = resolvePtyModulePath(remoteDir);
  const pty = new NodePtyExecutor(ptyPath ? { modulePath: ptyPath } : {});

  // ④ deps 装配：凭据权威在代理端（FileSecretStore 缺省 ~/.zero/secrets.enc）
  const handle = await startRemoteHost(
    {
      process: new UnixProcessManager(),
      pty,
      secrets: new FileSecretStore(),
    },
    {
      ...(args.bind !== undefined ? { bindAddress: args.bind } : {}),
      ...(args.port !== undefined ? { port: args.port } : {}),
      ...(args.idleTimeoutMs !== undefined ? { idleTimeoutMs: args.idleTimeoutMs } : {}),
      ...(args.gracePeriodMs !== undefined ? { gracePeriodMs: args.gracePeriodMs } : {}),
    },
  );

  // ⑥ 连接材料交付：state/session.json 先落盘，printReady（PROXY_READY 行）
  //    后输出——PROXY_READY 是屏障语义：deployer 解析到即认为部署完成，
  //    session.json 必须已持久化（下次部署的确定性停旧依赖此文件；
  //    真机 E2E 实证：先 print 后写存在窗口，deployer 返回时文件未落盘）
  const info = { address: handle.address, token: handle.token, pid: process.pid, startedAt: new Date().toISOString() };
  await writeSessionFile(info, remoteDir);
  printReady(info, remoteDir);

  // ⑦ 优雅退出链：SIGTERM（deployer 停旧）/ SIGINT → shutdown → onShutdown
  //    （remote-host 已接 killAll）→ exited → 清 session → exit(0)
  const cleanup = async () => {
    await removeSessionFile(remoteDir);
    process.exit(0);
  };
  process.on("SIGINT", () => void handle.shutdown("SIGINT").then(cleanup));
  process.on("SIGTERM", () => void handle.shutdown("SIGTERM").then(cleanup));
  const exitPoll = setInterval(() => {
    if (handle.server.sessionState === "exited") {
      clearInterval(exitPoll);
      void cleanup();
    }
  }, 200);
})().catch((error) => {
  console.error("agent-entry failed:", error);
  process.exit(1);
});
