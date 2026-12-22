# @zero/agent-transport

## 职责

连接层**公共契约与 WS 客户端实现**：在 `transport-contract` 三原语（invoke / stream / subscribe）之上定义连接生命周期、心跳、重连、幂等与能力协商。实现分布：

- Electron Main / Renderer → `@zero/agent-transport-ipc`
- Unix Proxy agent → `@zero/proxy-agent`（HTTP/WS 服务端）
- 客户端 WS 通道 → 本包 `WsManagedTransportChannel`（sessionScoped 重连 + 订阅自动恢复）

## 核心接口

| 导出 | 说明 |
|------|------|
| `TransportMedia` / `TransportEndpoint` | 介质类型（ipc/http/websocket）与端点地址 |
| `HeartbeatPolicy` | 心跳间隔 + 连续无响应断线阈值 |
| `ReconnectPolicy` | 退避重连策略；`sessionScoped` 会话级代理模式（重试预算耗尽即终态失败，总时长 ≤ 服务端 30s 去重窗口） |
| `CapabilitySet` | 协议版本 + 支持原语 + 扩展能力协商结果 |
| `ConnectionEvents` | connected / disconnected / capabilityNegotiated / authRefreshRequired |
| `AuthMaterial` | Bearer token 或进程内信任 |
| `InvokeOptions` | 幂等标记（idempotencyKey + retryable） |
| `ProxyAgentOptions` / `ProxySessionState` | 会话级代理生命周期参数与状态机（listening → connected → exiting → exited） |
| `TransportServer` | 服务端对称契约：listen / onInvoke / onStream / broadcast / 优雅收尾 shutdown |
| `ManagedTransportChannel` | 客户端通道契约：connect / disconnect / configure（心跳+重连）/ 断线排队重放 |
| `WsManagedTransportChannel` | WS 模式实现：`/ws?token=` 握手认证、能力协商、订阅自动恢复、断线排队重放 |
| `SESSION_RECONNECT_BACKOFF_MS` | sessionScoped 重试节奏 500ms/1s/2s/4s（总 7.5s < 30s 去重窗口） |
| `AGENT_GONE_MESSAGE` | 终态错误语义：「代理已退出，请重新 SSH 启动」（与网络故障区分） |

## 设计要点

- **服务端对称**：`TransportServer` 与 `ManagedTransportChannel` 是同一协议的两端，Unix Proxy 实现前者，Electron 宿主实现后者。
- **幂等重放**：断线期间排队的请求在重连后自动重放，靠 requestId 幂等保证不重复执行。
- **优雅收尾**：shutdown 前通知客户端 → 终止运行中任务 → 落盘任务状态（对接 agent-runtime checkpoint，格式待 runtime 实现提案协同定义）。

## 状态

[defined] [implemented] —— 契约 + WS 客户端通道已实现（见 `openspec/changes/proxy-agent/`）。

## PTY stream 适配（pty-executor 变更）

- `ptyStream(session, options?)`：PtySession → `AsyncIterable<PtyStreamEvent>`（data/exit/error 判别信封——消费方在同一迭代内感知会话死亡）；abort 信号联动 kill；高水位策略可配（缺省不丢弃保序）。

## 依赖

- `ws`（WS 客户端运行时，仅 `WsManagedTransportChannel` 使用）
