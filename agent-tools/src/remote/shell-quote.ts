/**
 * Shell 引用工具——确保远程 shell 命令中的参数不被错误展开。
 * 与 remote-shell.ts 中的 shellQuote 共享同一逻辑，但独立导出供 file-ops/search 使用。
 *
 * 使用标准 bash 单引号包裹 + 内部 `'` 转义为 `'\''`（结束引号、转义引号、重开引号）。
 */

export function shellQuote(s: string): string {
  // Replace ' with '\'' (end single-quote, escaped single-quote, start single-quote)
  return `'${s.replace(/'/g, "'\\''")}'`;
}