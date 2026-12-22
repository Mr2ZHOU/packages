# @zero/agent-tools-windows

## 职责

Windows 平台的**执行环境实现**：PowerShell Shell 执行器 + Windows 路径规范化 + ExecutionEnvironment 工厂。被 `agent-tools` 的 powershell-exec 适配层消费（`powershellShellExecutor`）。

## 核心导出

| 导出 | 说明 |
|------|------|
| `windowsShellExecutor` | PowerShell 执行器：`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass`；`windowsHide: true`；双轨超时（总超时 + idle 超时）；runScript 落临时 `.ps1` 执行后删除 |
| `createWindowsEnvironment(opts)` | 组装 ExecutionEnvironment（platform: "windows"，kind: local） |
| `normalizeWindowsPath(path)` | `/` → `\` |

## 设计要点

- **只依赖契约**：import 类型来自 `@zero/agent-tools-core`，不依赖 agent-tools。
- **与 Unix 实现对称**：execute 骨架与 `agent-tools-unix` 同构（single-resolve 守卫 / idle 续命 / spawnError 字段回传），仅进程终止方式不同（Windows 无进程组，直接 `child.kill()`）。
- **Git Bash 场景**：Windows + Git Bash 环境由 `agent-tools` 的 platform.ts 检测后改用 unix 执行器，本包只负责原生 PowerShell 路径。

## PTY 实现（pty-executor 变更）

- `./pty` 子路径：`NodePtyExecutor`（node-pty ConPTY 后端，Win10 1809+）——与 Unix 版同接口（三态生命周期 + dispose/replay）；ConPTY 不可用时 create 抛明确错误。
- **验证状态**：[implemented-untested]——开发环境为 WSL（无 ConPTY）；验证路径：目标 Windows 机器或 CI 上 `node --test dist/pty-executor.test.js`（PowerShell 会话往返 + exit 事件 + dispose/replay 生命周期）。

## 依赖

- `@zero/agent-tools-core`（契约）
