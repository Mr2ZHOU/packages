import { getPlatform } from "../platform.js";
import { bashShellExecutor } from "./bash-exec.js";
import { powershellShellExecutor } from "./powershell-exec.js";
import { killAllUnixShellProcesses } from "@zero/agent-tools-unix";
import { killAllWindowsShellProcesses } from "@zero/agent-tools-windows";
import { killAllManagedProcesses } from "../shared/run-process.js";
import type { ShellExecutor, ShellKind } from "./types.js";

/**
 * 当前平台 shell ：
 * - Windows   PowerShell
 * - Linux / WSL   bash
 */
export function resolveShellKind(): ShellKind {
  const p = getPlatform();
  return p.isWindows ? "powershell" : "bash";
}

const EXECUTORS: Record<ShellKind, ShellExecutor> = {
  bash: bashShellExecutor,
  powershell: powershellShellExecutor,
};

/** 当前平台对应的 Shell  */
export function getShellExecutor(kind?: ShellKind): ShellExecutor {
  const resolved = kind ?? resolveShellKind();
  return EXECUTORS[resolved];
}

export async function killAllShellProcesses(timeoutMs = 2_000): Promise<void> {
  await Promise.allSettled([
    killAllWindowsShellProcesses(timeoutMs),
    killAllUnixShellProcesses(timeoutMs),
    killAllManagedProcesses(timeoutMs),
  ]);
}

export type { ShellExecutor, ShellKind, ExecResult } from "./types.js";
export { bashShellExecutor } from "./bash-exec.js";
export { powershellShellExecutor } from "./powershell-exec.js";
