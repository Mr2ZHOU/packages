/** Shell 执行后端种类：Unix 系走 bash，Windows 原生走 PowerShell */
export type ShellKind = "bash" | "powershell";

export interface ExecResult {
  success: boolean;
  output: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  idleTimedOut: boolean;
  spawnError?: string;
  progressFooter: string;
}

/**
 * Shell 执行器抽象：同一能力、按平台拆实现。
 * 调用方（shell_exec 工具）只依赖本接口，不感知 bash / PowerShell 细节。
 */
export interface ShellExecutor {
  readonly kind: ShellKind;
  run(command: string, timeoutMs: number, idleTimeoutMs: number, cwd?: string, stdin?: string, env?: Record<string, string>): Promise<ExecResult>;
  runScript(script: string, timeoutMs: number, idleTimeoutMs: number, cwd?: string, stdin?: string, env?: Record<string, string>): Promise<ExecResult>;
}
