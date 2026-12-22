# @zero/agent-tools-unix

## 职责

Unix/Linux 平台的**执行环境实现**：bash Shell 执行器 + Unix 路径规范化 + ExecutionEnvironment 工厂。被 `agent-tools` 的 bash-exec 适配层消费（`bashShellExecutor`）。

## 核心导出

| 导出 | 说明 |
|------|------|
| `unixShellExecutor` | bash 执行器：`/bin/bash -c`；进程组 kill（`detached` + `process.kill(-pid)`）；双轨超时（总超时 + idle 超时，每个输出 chunk 续命）；runScript 落临时 `.sh` 执行后删除 |
| `createUnixEnvironment(opts)` | 组装 ExecutionEnvironment（platform: "unix"，kind: local/proxy） |
| `createRemoteUnixEnvironment(opts)` | SSH 远程环境工厂（kind: "ssh"） |
| `normalizeUnixPath(path)` | `\` → `/` |

## 设计要点

- **只依赖契约**：import 类型来自 `@zero/agent-tools-core`，不依赖 agent-tools。
- **进程组终止**：超时先 SIGTERM 整组，200ms 宽限后兜底 finish，避免孙子进程占管道导致 close 事件不触发。
- **远程接入**（decouple tasks 2.5 未完成项）：SSH/Proxy Unix 实现接入远程 ExecutionEnvironment，让通用工具不直接依赖 ssh2。

## PTY 实现（pty-executor 变更）

- `./pty` 子路径：`NodePtyExecutor`（node-pty forkpty 后端）——三态生命周期 + dispose/replay（每会话环形缓冲）+ 诚实降级（node-pty 缺失时 create 抛明确错误）。
- **部署前提**：node-pty 为原生模块，npm 离线环境下从 `~/.zero/cache/node-pty-*.tgz` 解压到本包 `node_modules/node-pty`，经 node-gyp rebuild 编译（需 node-addon-api；Node 24 用 node-pty 1.1.0-beta34 + node-addon-api 7.x，1.0.0 的 nan 与 Node 24 V8 不兼容）。
- 测试：`node --test dist/pty-executor.test.js`（真实 bash 会话 8 项：echo 往返 / exit 事件 / 死面板回看 / dispose 幂等 / kill 长驻 / replay 增量 / resize / 降级）。

## 依赖

- `@zero/agent-tools-core`（契约）
