#!/usr/bin/env node
/**
 * proxy-agent CLI — SSH 登录后手动启动的会话级代理。
 *
 * 用法：proxy-agent [--port N] [--bind addr] [--idle-ms N] [--grace-ms N]
 * 默认绑定 127.0.0.1（SSH 隧道访问）；0.0.0.0 直连为高级选项。
 */

import { ProxyAgentServer } from "./index.js";
import { printReady, writeSessionFile, removeSessionFile } from "./session-file.js";

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const bind = argValue("--bind") ?? "127.0.0.1";
  const port = argValue("--port") ? Number(argValue("--port")) : undefined;
  const idleTimeoutMs = argValue("--idle-ms") ? Number(argValue("--idle-ms")) : undefined;
  const gracePeriodMs = argValue("--grace-ms") ? Number(argValue("--grace-ms")) : undefined;

  const server = new ProxyAgentServer(
    { bindAddress: bind, ...(port !== undefined ? { port } : {}), ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}), ...(gracePeriodMs !== undefined ? { gracePeriodMs } : {}) },
    {
      // 任务执行 handler 由宿主注入；CLI 独立运行时无业务 handler
      onShutdown: async () => {
        /* 宿主落盘钩子：CLI 模式无任务状态 */
      },
    },
  );

  const { address, token } = await server.listen();
  const info = { address, token, pid: process.pid, startedAt: new Date().toISOString() };
  printReady(info);
  await writeSessionFile(info);

  const cleanup = async () => {
    await removeSessionFile();
    process.exit(0);
  };
  process.on("SIGINT", () => void server.shutdown("SIGINT").then(cleanup));
  process.on("SIGTERM", () => void server.shutdown("SIGTERM").then(cleanup));
  // 轮询等待 exited（shutdown 完成后清理 session 文件并退出）
  const exitPoll = setInterval(() => {
    if (server.sessionState === "exited") {
      clearInterval(exitPoll);
      void cleanup();
    }
  }, 200);
}

void main().catch((error) => {
  console.error("proxy-agent failed:", error);
  process.exit(1);
});
