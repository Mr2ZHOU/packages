# @zero/agent-observability

## 职责

统一事件与审计公共契约。目标：能回答「谁在什么时候、用什么模型、调用了什么工具、谁批准了、花了多少 token、产物是什么」。现有 logger / metrics / trace 收敛到此（见 agent-observability-impl 变更）。

## 核心接口

| 导出 | 说明 |
|------|------|
| `AgentEventKind` | 事件类型联合：task.* / checkpoint.saved / model.* / tool.* / approval.* / compact.performed / transport.* / artifact.created / security.decision / log.entry / run.exit |
| `AgentEvent` | 事件（eventId / kind / at（UTC ISO）/ correlation 关联主体 / payload） |
| `EventQuery` | 查询（kinds 任一命中 / correlation 全键 AND / since / until 含边界 / limit 缺省 100） |
| `ObservabilityStore` | emit（写入）/ query（按关联 ID 与时间范围检索）/ export（写 JSONL 文件，返回文件路径） |
| `./runtime-bridge` 子路径 | `runtimeEventToAgentEvent(ev, base?)` — agent-runtime RuntimeEvent → AgentEvent 桥接（kind 同名直映、correlation 携带 taskId/sessionId、payload 原样；宿主装配：eventSink → 桥接 → emit） |

## payload 约定

payload 为实现定义 schema，各 kind 约定如下（实现与调用方共同遵守）：

| kind | payload 形状 |
|------|-------------|
| `log.entry` | `{ level: "debug"\|"info"\|"warn"\|"error", component: string, message: string, data?: Record<string, unknown> }` |
| `run.exit` | 完整 SDK 飞行记录快照（agent-runner `SdkCallRecord`，含 exit 阶段信息） |
| `model.response` | `{ model, provider, usage?: {...}, cost?: { inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, model, provider, costUsd? } }`——costUsd 由宿主 emit 时按当时价格计算，缺省按 0 聚合（订阅优先） |
| `tool.result` | `{ durationMs, success, errorType? }`（吸收旧 ToolMetric 四字段语义） |
| `security.decision` | 沿用 agent-security 审计流事件形状 |
| `task.started` / `task.status` | `{ task?, outcome?, summary?, artifacts? }`（编排桥接映射产出） |

## 设计要点

- **correlation 关联**：taskId / sessionId / requestId 把分散事件串成完整链路；编排桥接用 `parentTaskId`/`role`/`depth` 承载调度树。
- **脱敏协同**：emit 时脱敏为主（`redact` 注入，接 `agent-secrets` 的 `createRedactor(store)` 快照式脱敏器；`FileSecretStore.onChange → redactor.reload` 闭合快照陈旧窗口），export 复检兜底。
- **保留策略**：默认不清理（审计完整性优先）；`retentionDays` 显式 opt-in + `prune()` 显式触发，无后台定时器。
- **收敛目标**（tasks 2.8）：
  - `agent-tools/src/shared/logger.ts`、`shared/metrics.ts` → 事件写入（已删除，调用点改 emit `log.entry`）
  - `agent-types/trace.ts`（TraceStore / CostTracker 旧类型）→ 删除（数据语义收编为 payload 约定）
  - `agent-runner/sdk-call-record.ts` 飞行记录（目前 console.log dump）→ 改接 ObservabilityStore.emit（`run.exit`）

## 状态

[defined] [implemented]（DefaultObservabilityStore：node:sqlite 后端 + emit 脱敏 + retention opt-in + `./stats`/编排桥接子路径，见 agent-observability-impl 变更）。

### 宿主接线指引

```ts
import { DefaultObservabilityStore } from "@zero/agent-observability";
import { createRedactor } from "@zero/agent-secrets";
import { setEventSink } from "@zero/agent-tools";

const redactor = createRedactor(secretStore);
await redactor.reload();
const obs = new DefaultObservabilityStore({ redact: redactor.redact }); // retentionDays 可选

// 闭合快照陈旧窗口：secret 变更后重建脱敏快照
secretStore.onChange = () => void redactor.reload();

// agent-tools 内部 warn → log.entry 事件（无 sink 时回退 console.warn）
setEventSink(obs);

// runner 飞行记录：异常出口 emit run.exit（无 sink 时 console.log dump）
const runner = createRunner({ selection, credentials, observability: obs });

// costUsd：宿主 emit model.response 时按 ModelRegistry 当时定价计算（缺省按 0 聚合）
// 编排桥接：onOrchestrationEvent 回调里 orchestrationEventToAgentEvent(ev, base) → obs.emit
```

## 依赖

- 无 runtime 依赖（纯契约包）
