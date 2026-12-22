# @zero/agent-tools-core

## 职责

平台无关的**工具契约层**：定义 ToolProvider / ProviderRegistry / ShellExecutor / FileOps / SearchOps / ExecutionEnvironment 等注入接口。平台实现（`agent-tools-unix` / `agent-tools-windows`）只依赖本包，不反向依赖 `agent-tools`。

## 核心接口

| 导出 | 说明 |
|------|------|
| `Tool` / `ToolDefinition` / `ToolResult` | re-export 自 `@zero/agent-types`（`CoreToolResult` 别名） |
| `ToolFactoryCtx` | 工具构造期上下文（索引签名，业务可附加任意键） |
| `ToolDescriptor` | 工具元信息（name / description / provider / paramsSchema / source） |
| `ToolProvider` | 工具来源抽象：list()（不构造实例）+ build(name, ctx)（不认识返回 null） |
| `ProviderRegistry` | 按注册顺序遍历 providers 的极简注册表（build / listAll） |
| `ShellKind` / `ExecResult` / `ShellExecutor` | Shell 执行器契约（run / runScript，双轨超时：总超时 + idle 超时） |
| `FileOps` / `ReadFileResult` 等 | 文件读写/编辑/列目录契约 |
| `SearchOps` / `GrepParams` / `GlobParams` | grep / glob 搜索契约（engine: local / remote） |
| `ExecutionEnvironment` | 执行环境聚合：id + platform（windows/unix）+ kind（local/proxy/ssh）+ shell/file/search |

## 设计要点

- **依赖方向**：平台 providers 依赖本包契约；通用工具逻辑（`agent-tools`）通过 ExecutionEnvironment 注入平台实现，绝不反向。
- **与 agent-tools 的关系**：本包是 migration-matrix 规划的「平台无关层」；`agent-tools` 内的 `provider.ts` / `registry.ts` / `shell/types.ts` 是迁移前的旧副本，待统一 re-export 去重（见 decouple-agent-core-packages tasks 2.1/2.2）。

## PTY 会话契约（pty-executor 变更）

| 导出 | 说明 |
|------|------|
| `PtySession` | 交互式会话句柄：write / resize / kill / **dispose** / onData / onExit / **exitInfo?** |
| `PtyExecutor` | 会话管理器：create / get / list / **replay(terminalId, sinceByte?)** |
| `PtyExitInfo` / `PtyCreateOptions` / `PtySessionInfo` / `PtyReplayResult` / `PtyStreamEvent` | 支撑类型 |
| `./pty-mock` 子路径 | `MockPtyExecutor` 测试夹具（非公共 API，供跨包测试复用） |

- **三态生命周期**：running → exited（缓冲保留，write/resize 静默丢弃）→ disposed（释放）。exit ≠ 销毁（对齐 VS Code 死面板可回看）。
- **kill vs dispose**：kill 只管进程（SIGTERM → 2s 宽限 → SIGKILL，幂等）；dispose 只管对象生命周期（alive 先 kill 等 exit，幂等返回 boolean）。
- **replay 是重连通用机制**：list → replay(sinceByte) → 续 onData；字节偏移增量；每会话环形缓冲 cap 缺省 1MB（满丢头部）。
- **远程兼容三点**（注释钉死）：env 为 Record<string,string>、resize 独立方法、exitCode 只承诺 0 = 正常——RemotePtyExecutor（2.13）零 BREAKING。

## 依赖

- `@zero/agent-types`（Tool 基础类型）
