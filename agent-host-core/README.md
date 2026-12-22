# @zero/agent-host-core

## 职责

能力宿主装配层（host-dual-mode 变更）：domain handlers 注册表可装配到两个后端——本机（Electron Main + IpcTransportServer）或远端（proxy-agent + ProxyAgentServer）。服务实现零 Electron 依赖（electron-guard 强制）。

## 核心导出

| 导出 | 说明 |
|------|------|
| `HostAssembly` | 装配器：register(domain handlers) → attachToIpc / attachToProxy |
| `DomainHandlers` / `ServerRegistrar` | domain 契约与两后端公共注册面 |
| `builtinDomains(deps)` | 内置 domain 首批：process / terminal / secrets（透传注入的平台实现） |
| `LocalPortForwardManager` | PortForwardManager 本机 no-op 实现 |
| `assembleLocalHost(deps)` | 本机形态装配函数 |
| `localExitCleanup(deps)` | 退出清理编排：killAll + PTY dispose，best-effort |

## 设计要点

- **双后端对称**：同一组 handlers 经 `attachToIpc`（逐 domain/action 注册）或 `attachToProxy`（单 handler + `__route` 信封拆包）装配，invoke 路由行为一致（smoke 断言）。
- **依赖注入**：本包不知道 ConPTY / node-pty / FileSecretStore，宿主装配时传入 `ProcessManager` / `PtyExecutor` / `HostSecretStore`。
- **Electron 隔离**：`electron-guard`（构建产物可执行）扫描 src 无 electron import；safeStorage/webview 只在本机后端装配（2.13b）。
- **远端 invoke 约定**：params 形状 `{ __route: { domain, action }, args }`（proxy-agent HTTP body 无 domain/action 字段）；WS stream 协议原生带 domain/action 直接透传。

## 状态

[implemented]（host-dual-mode 变更，2026-09-07）
