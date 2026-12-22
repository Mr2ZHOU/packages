const EXPLORATION_TOOLS = [
  "list_directory",
  "glob",
  "grep",
  "file_read",
] as const;

/**
 * Build role/mode-aware routing text from tools actually available to the role.
 * Never mandates a tool that is not in `availableToolNames`.
 * Platform-agnostic: does not mention shell kind or OS name.
 */
export function platformToolRoutingHint(
  availableToolNames: Iterable<string>,
): string {
  const available = new Set(availableToolNames);
  const exploration = EXPLORATION_TOOLS.filter((n) => available.has(n));
  const hasShell = available.has("shell_exec");
  const hasVault = false;

  const lines: string[] = ["## 工具分流（探查 vs 进程）"];

  lines.push(
    "- 列目录 / 按名找文件 / 搜内容 / 读已知路径优先用原生 FS 工具；不要改用 shell 列目录。",
  );

  if (exploration.length > 0) {
    lines.push(
      `- 主机文件系统探查（列目录 / 按名找文件 / 搜内容 / 读已知路径）优先用你已有的：\`${exploration.join("`, `")}\`。`,
    );
  }

  if (hasShell) {
    lines.push(
      "- `shell_exec` 用于进程类工作：`npm` / `pnpm` / `git` / 构建脚本等。不要用它做 `ls`/`dir`/`find` 探查。",
    );
  }

  lines.push(
    "- 无 UI / 子角色（无法点审批）时更应优先原生探查工具，避免探查型 shell 卡在审批。",
  );

  return lines.join("\n");
}
