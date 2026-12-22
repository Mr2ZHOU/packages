# @zero/transport-contract

## 职责

传输层**双通道统一契约**：定义 TransportChannel 三原语（invoke / stream / subscribe）、请求/响应/事件信封、错误码枚举、流式五态对齐与取消语义。是 Service 层的唯一事实来源——IpcTransport 与 HttpTransport 只做「信封 ↔ 原语」的序列化适配，不做二次业务转换。

## 核心导出

### types.ts — 三原语契约

| 导出 | 说明 |
|------|------|
| `TransportErrorCode` | 错误码枚举（INVALID_REQUEST / UNAUTHORIZED / TIMEOUT / CANCELLED / INTERNAL 等） |
| `TransportError` | 错误信封（code / message / detail） |
| `InvokeRequest` / `TransportResponse<T>` | invoke 信封（requestId UUID 用于取消与去重） |
| `TransportEvent<T>` | subscribe 事件（channel / payload / ts） |
| `StreamEvent<T>` | 流式五态：start / data / end / error / abort |
| `StreamHandle` | streamId + cancel()（等价 AbortController.abort） |
| `TransportChannel` | 三原语统一抽象（kind: ipc / http；均接受 AbortSignal） |

### mapping.ts — channel ↔ route 映射

| 导出 | 说明 |
|------|------|
| `buildChannel(domain, action)` | IPC channel：`{domain}:{action}` |
| `channelToRoute` / `routeToChannel` | HTTP route：`/api/{domain}/{action}`（双向可逆） |
| `channelToWsRoute` | WS topic：`/ws/{domain}/{action}` |

### pillars.ts — IDE 通道注册表（@deprecated）

| 导出 | 说明 |
|------|------|
| `PILLAR_CHANNELS` / `ALL_PILLAR_CHANNELS` / `getPillarChannel` | 六大支柱（P1 索引 ~ P6 上下文）的通道定义 |

> **@deprecated**：IDE channel registry 已迁移到 `products/code-studio/contract`（`IDE_CHANNELS`）。
> 本文件与仅被它使用的 `mapping.ts` 待 transport 实现提案（tasks 2.1）落地后删除；
> 通用 transport 保留 types.ts 原语，IDE 通道在 IDE 产品侧注册。

## 消费方

- `agent-transport-ipc`：IPC 介质实现（唯一当前实现）
- `proxy-agent`：HTTP/WS 服务端实现
- `agent-transport`：连接生命周期契约（在其上叠加心跳/重连/协商）

## 依赖

- 无 runtime 依赖（纯契约包）
