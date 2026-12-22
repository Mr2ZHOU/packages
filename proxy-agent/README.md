# @zero/proxy-agent

## 职责

Unix 会话代理：实现 `agent-transport` 的 TransportServer 契约——HTTP/WS 双协议服务、token 认证、去重窗口、心跳、生命周期状态机与优雅收尾。由用户 SSH 登录远程主机后手动启动，Electron 宿主（经 SSH 隧道）连接。

## SSH 启动流程（默认用法）

1. SSH 登录远程主机后启动代理：
   ```bash
   npx proxy-agent            # 或 node dist/cli.js
   ```
2. 代理打印机器可解析行（供宿主解析）与人类可读提示：
   ```
   PROXY_READY address=127.0.0.1:41235 token=...
   ```
   同时写入 `~/.zero-proxy/session.json`（0600，含 pid 便于 `kill`），进程退出时自动删除。
3. 本地建立 SSH 隧道（默认监听 127.0.0.1，必须经隧道访问）：
   ```bash
   ssh -L 41235:127.0.0.1:41235 user@remote-host
   ```
4. Electron 宿主用 `WsManagedTransportChannel`（`@zero/agent-transport`）连接 `127.0.0.1:41235`，token 取自 stdout 或 session.json。

### 直连（高级选项）

`--bind 0.0.0.0` 可让代理监听所有网卡供直连访问，**暴露面更大，仅建议在受信内网使用**；token 认证始终必填。

### CLI 参数

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `--port N` | 监听端口 | 随机 |
| `--bind addr` | 监听地址 | `127.0.0.1` |
| `--idle-ms N` | 无连接 idle 超时 | 300000（5min） |
| `--grace-ms N` | 全断后宽限重连期 | 60000（60s） |

## 协议与生命周期

- **HTTP POST /invoke**：Bearer token 认证 + 30s 去重窗口（`DEDUP_WINDOW_MS`，重试总时长必须 ≤ 该窗口）
- **WebSocket /ws?token=**：stream 五态推送、subscribe 广播、JSON 协议心跳（连续 `heartbeatMissLimit` 次无响应 → 优雅收尾）
- **状态机**：`listening → connected → exiting → exited`
  - LISTENING 状态 idleTimeoutMs 内无连接 → 退出
  - 所有客户端断开后 gracePeriodMs 内未重连 → 退出
- **优雅收尾（固定顺序）**：广播 `server-shutting-down`（含原因）→ 终止运行中任务（onShutdown handler，宿主落盘任务状态）→ 关闭 HTTP/WS 监听 → `exited` → `process.exit(0)`

## 核心导出

| 导出 | 说明 |
|------|------|
| `ProxyAgentServer` | 服务端主体（sessionState / clientCount / address） |
| `ProxyServerHandlers` | onInvoke / onStream / onShutdown（宿主注入业务与收尾逻辑） |
| `DEFAULT_OPTIONS` | 默认生命周期参数（idle 5min / grace 60s / 心跳 5s × 3 次） |
| `DEDUP_WINDOW_MS` | invoke 去重窗口（30s） |

## 设计要点

- **安全**：token 随机生成、监听 127.0.0.1（直连 0.0.0.0 为高级选项）；凭据不落日志。
- **落盘协同**：onShutdown 的任务状态格式与 `agent-runtime` checkpoint 对接（接口预留，格式待 runtime 实现提案协同定义）。
- **宿主应用**：本包是 tasks 2.13 中 unix-proxy 宿主的核心库，不是可执行入口。

## 依赖

- `@zero/agent-transport`（ProxyAgentOptions / ProxySessionState 契约）
- `ws`（WebSocket 服务）

## 部署模式（host-dual-mode 变更）

除手动 SSH 启动外，proxy-agent 现支持部署器自动启动（`@zero/agent-host-remote` 的 `RemoteDeployer`）：

1. 探测远端 node/glibc/arch（glibc < 2.28 明确报错）
2. SFTP 上传 esbuild bundle（+ 无 node 时便携运行时 tarball）+ checksum 校验
3. `setsid nohup node bundle/agent.cjs` 启动 → 解析 `PROXY_READY` 行拿 token
4. 宿主经 ssh2 forwardOut 建隧道 → `WsManagedTransportChannel` 连接

远端装配（`startRemoteHost`）把同一套 domain handlers（agent-host-core）接到本服务器：
onShutdown 时执行 `ProcessManager.killAll()`（服务型子进程兜底清理）后再 exited。
手动 SSH 启动路径保持兼容（本 README 上文流程不变）。
