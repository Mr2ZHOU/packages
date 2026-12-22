/**
 * Token 交付：stdout 机器可解析行 + ~/.agent-proxy/state/session.json（0600）。
 * 进程退出时删除 session 文件。
 *
 * 协议修订（agent-host-remote-packaging D5）：printReady 行补 pid= 字段——
 * deployer 的 parseProxyReady 正则要求 pid，session.json 本就含 pid，stdout 对齐之。
 * 路径归位：~/.zero-proxy → ~/.agent-proxy/state/（修复文档/代码三张皮漂移，
 * 部署目录统一 ~/.agent-proxy，见 host-dual-mode design D10）。
 */

import { mkdir, writeFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ProxySessionInfo {
  address: string;
  token: string;
  pid: number;
  startedAt: string;
}

export function sessionFilePath(remoteDir = join(homedir(), ".agent-proxy")): string {
  return join(remoteDir, "state", "session.json");
}

export function printReady(info: ProxySessionInfo, remoteDir?: string): void {
  // 机器可解析行（pid 供 deployer 确定性停旧，见 host-dual-mode D10 ⑥）
  console.log(`PROXY_READY address=${info.address} token=${info.token} pid=${info.pid}`);
  // 人类可读提示
  console.log(`Proxy agent listening on ${info.address}`);
  console.log(`Session file: ${sessionFilePath(remoteDir)}`);
  console.log("Waiting for Electron to connect… (exits on idle timeout / heartbeat loss)");
}

export async function writeSessionFile(info: ProxySessionInfo, remoteDir?: string): Promise<void> {
  const path = sessionFilePath(remoteDir);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(info, null, 2), { mode: 0o600 });
}

export async function removeSessionFile(remoteDir?: string): Promise<void> {
  await unlink(sessionFilePath(remoteDir)).catch(() => {});
}
