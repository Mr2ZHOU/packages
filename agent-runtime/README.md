# @zero/agent-runtime

## 职责

任务宿主**公共契约**（仅接口，无实现）：任务启动/暂停/恢复、断线与重启恢复、产物关联、检查点。解决「长任务跨进程生命周期」问题——任务状态必须可持久化，进程重启后可从 checkpoint 恢复。

## 核心接口

| 导出 | 说明 |
|------|------|
| `TaskStatus` | queued / running / waiting-approval / paused / completed / failed / cancelled |
| `TaskDescriptor` | 任务描述（taskId / sessionId / role / prompt） |
| `TaskCheckpoint` | 单调递增序号 + 可恢复执行状态快照（序列化格式由实现定义） |
| `TaskArtifact` | 产物（kind：file / text / media / diff；ref：路径 / URI / blob id） |
| `TaskEvents` | onStatusChange / onCheckpoint / onArtifact |
| `AgentHost` | 任务级宿主：submit / resume / get / list / shutdown；一个宿主可并发运行多个任务 |
| `TaskHandle` | 单任务句柄：pause / resume / cancel / checkpoints / artifacts / subscribe |

## 设计要点

- **与 orchestrator 的边界**：`agent-orchestrator` 是多角色调度内核（delegate/handoff/pipeline），本包是任务级宿主（持久化、恢复、产物）——两者不重叠。
- **durable store 选型**（SQLite vs 文件）待实现提案决定。
- **落盘格式协同**：proxy-agent 优雅收尾的落盘格式与本包 checkpoint 字段对齐（见 proxy-agent/design.md）。

## 状态

[defined] [implemented] —— 见 `openspec/changes/agent-runtime-impl/`。

## 实现说明

- `DefaultAgentHost`：状态机 + 持久化 + 恢复调度；执行委托给注入的 `TaskRunner`
- `FileTaskStore`：JSON 文件后端（原子写 tmp+rename），默认 `~/.zero-runtime/tasks/`
- `TaskSnapshot`：双轨统一检查点格式——OpenAI 轨存 `messages` 快照；Anthropic 轨存 `anthropicSession.sessionId`（transcript 由 SDK 持久化，`CLAUDE_CONFIG_DIR` 可重定向）
- `OpenAiTrackRunner` / `AnthropicTrackRunner`：双轨 TaskRunner 参考实现
- pause 语义：协作式（round 边界生效）；Anthropic 轨经 `interrupt()` 中断当前 turn
- **模型选型接线（agent-models-impl）**：track-runners 的构造参数（baseUrl/key/model）由宿主按新链路组装——`registry.select(...)` → `store.get(keyRef)` → `createRunner(...)`（见 agent-models README）；本包代码不改

## 依赖

- 无 runtime 依赖（纯契约包）
