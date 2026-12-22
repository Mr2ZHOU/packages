# @zero/agent-ask-user

## 职责

人机交互（Ask User）与分级审批的**独立能力包**：请求/响应/取消/超时协议 + 按操作类别和风险等级的 ApprovalPolicy。支持有 UI、无 UI、远程 UI 和分级审批场景复用（decouple-agent-core-packages tasks 4.1–4.5）。

## 核心接口

### Ask User 协议

| 导出 | 说明 |
|------|------|
| `AskUserRequest` / `AskUserOption` | 提问（requestId / question / options / expiresAt） |
| `AskUserAnswer` | 回答联合：answered（value）/ cancelled / expired |
| `AskUserResolver` | 协议接口：ask / resolve / cancel |
| `AskUserListeners` | onRequest / onExpired（UI 通道挂载点） |
| `InMemoryAskUserResolver` | 进程内实现：超时自动 expired、listener 异常转 cancelled、pendingIds() |

### 分级审批

| 导出 | 说明 |
|------|------|
| `ApprovalMode` | always / risk-based / none |
| `ApprovalOperation` | shell / file-read / file-write / browser / delegation |
| `ApprovalRisk` | low / medium / high / critical |
| `ApprovalPolicy` / `ApprovalDecision` | 策略接口与判定结果（decision / interactive / reason） |
| `DefaultApprovalPolicy` | 默认策略：critical 恒 deny（硬性安全门）、high 恒 prompt、其余按 mode 与 risk |
| `ApprovalBridge` / `InMemoryApprovalBridge` | 审批桥（request → Promise allow/deny，可 cancel） |

## 设计要点

- **硬性安全门**：`DefaultApprovalPolicy.decide` 对 critical 一律 deny，不受 mode 影响——该决策表已并入 agent-security 的 approval 域（agent-security-impl），`ApprovalPolicy`/`DefaultApprovalPolicy` 已标记 @deprecated，下个清理窗口删除。
- **ApprovalBridge 保留**：PolicyEngine 是判定者（decision=prompt），Bridge 是 prompt 决策的执行通道（依赖 UI 传输），两者分工而非重复；runtime 的 `waiting-approval` 状态按此分工对接。
- **与 runner 内 manager 的关系**：`agent-runner/src/ask-user/manager.ts`（`askUserQuestionManager`，SDK canUseTool 专用，SSE 通路）是另一套实现，两套 API 形状不同（`AskUserAnswer` vs `AskUserResolution`）。该交互协议统一不在 agent-security-impl 范围内（另案或并入 2.13 宿主应用）。

## 依赖

- 无 runtime 依赖
