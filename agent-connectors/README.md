# @zero/agent-connectors

## 职责

外部服务连接器公共契约 + **ConnectorRegistry**（轮询/游标/事件分发）+ RSS / GitHub 连接器实现。具体连接器（gmail / calendar / slack / feishu / notion / drive 等）各自实现 Connector 接口；凭据通过 `agent-secrets` 注入，不进入本包。

## 核心接口

| 导出 | 说明 |
|------|------|
| `ConnectorKind` | 连接器类别：email / calendar / chat / docs / storage / crm / social / media / code |
| `ConnectorAccount` | 账户（OAuth scope 摘要 + connectedAt） |
| `SyncCursor` | 增量同步游标（时间戳 / page token） |
| `ConnectorItem` | 拉取项（kind：message / event / file / post 等 + payload） |
| `ConnectorFetchInput` / `ConnectorFetchResult` | 增量拉取（cursor 续传 / hasMore） |
| `ConnectorCapability` | 能力声明：fetch / act / webhook（宿主据此派发，不探测方法存在性） |
| `ConnectorActionResult` | 动作结果（ok / outputItemId? / error? / retryable?） |
| `ConnectorActionDescriptor` | 动作描述符（action / description / paramsSchema JSON Schema） |
| `ConnectorActOptions` | act 可选项（idempotencyKey——WorkflowEngine step 重试安全的前提） |
| `Connector` | 统一接口：capabilities + listAccounts / beginAuth / completeAuth / fetch / act? / listActions? / disconnect? / registerWebhook? |
| `ConnectorEvent` / `ConnectorError` | 事件出口（轮询新 item / 双类错误 transient·auth） |
| `ConnectorAccountState` | 账户运行态：idle / polling / backoff / needsReauth / stopped |
| `PollScheduler` | 轮询调度注入位（缺省内置 setInterval；2.12 SchedulerService 可接管） |
| `ConnectorRegistry` | 注册/轮询/游标持久化/事件分发（见 registry.ts） |
| `RssConnector` / `GitHubConnector` | 内置连接器（见 connectors/） |
| `connectorActionsToTools` | act→Tool adapter：连接器动作暴露为 LLM 工具（见 tool-adapter.ts） |

## 设计要点

- **OAuth 流程分离**：beginAuth 返回授权 URL，宿主完成回调后调 completeAuth 换账户——包内不持有凭据。
- **能力声明**：capabilities 必填；action 为自由字符串，类型安全由 listActions 的 paramsSchema 承担（与 ToolDefinition.input_schema 同模式）。
- **act 幂等**：idempotencyKey 存在时实现必须保证同 key 不产生第二次副作用（服务端幂等或本地记录）。
- **事件路径**：本地优先产品公网不可达，webhook 接收为 non-goal；轮询 + SyncCursor 为唯一现实事件源，registry 内置轮询 + PollScheduler 注入位。
- **游标归 registry**：连接器无状态，per (connectorId, accountId) 游标与账户档案由 registry 持久化（JSON 原子写，默认 `~/.zero/connectors/`）。
- **错误双类**：transient（指数退避 30s×2 封顶 30min）/ auth（needsReauth + 暂停轮询，等宿主重连）。
- **github_search 决策**（已关闭）：`agent-tools/tools/github.ts` 保留独立工具——无状态单次查询，无账户/游标/webhook 语义，token 已 keyRef 化（`tool.github.token`）；`ConnectorKind` 的 "code" 由 GitHub 事件同步连接器承接（事件同步 ≠ 一次性搜索）。

## 状态

[defined] [implemented] —— 框架 + RSS/GitHub 连接器（agent-connectors-impl / tasks 2.10a）；OAuth 连接器（gmail/calendar）与回调宿主随 2.10b（依赖 2.13）。

## 宿主接线指引

- **注册与轮询**：`const registry = new ConnectorRegistry({ statePath })` → `registry.register(new RssConnector({ feedUrl }))` → `await registry.connect("rss", "default", { pollIntervalMs })` → `registry.onEvent((e) => ...)` 订阅事件（2.12 WorkflowEngine 的 connector-event 触发源）。
- **调度接管**：2.12 SchedulerService 就绪后，构造时传 `scheduler`（实现 `PollScheduler.register`）即可收编全部轮询，业务代码零改动。
- **needsReauth 处理**：`registry.onError` 收到 `kind: "auth"` 后账户暂停轮询；宿主提示用户重连，凭据更新后再次 `connect()` 即恢复。
- **PAT 注入**：GitHub 连接器 token 由宿主从 keyRef `tool.github.token`（agent-secrets）解析后传入构造参数；轮询间隔经 `GitHubConnector.clampInterval()` clamp 下限 60s。
- **动作暴露为工具**：`await connectorActionsToTools(connector, accountId)` 生成 LLM 可调 Tool（仅 capabilities 含 "act" 的连接器）；调用方传 `__idempotencyKey` 参数保证工作流重试安全。
- **进程退出**：`registry.stopAll()` 停止全部轮询（游标已持久化，重启续传）。

## 依赖

- 无 runtime 依赖（内置 fetch；@zero/agent-types 仅 adapter 的类型依赖）
