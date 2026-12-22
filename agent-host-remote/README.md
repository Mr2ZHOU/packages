# @zero/agent-host-remote

## 职责

远端形态部署与装配（host-dual-mode 变更）：SSH 探测 → 打包上传 → 自动启动 → 隧道连接的部署器，以及 proxy-agent 上的能力宿主装配（与 agent-host-core 同一套 domain handlers）。

## 核心导出

| 导出 | 说明 |
|------|------|
| `RemoteDeployer` | 部署器：probe() → upload() → start() → deploy() 全链路 |
| `parseProbeOutput` / `versionAtLeast` | 探测协议（node ≥ 22.13 / glibc ≥ 2.28 / arch） |
| `parseProxyReady` | PROXY_READY 机器可解析行解析（address/token/pid） |
| `sha256` | 上传 checksum 校验 |
| `startRemoteHost(deps, options)` | 远端能力宿主装配：ProxyAgentServer + builtinDomains + onShutdown → killAll |
| `SshExec` | SSH 执行面接口（真实实现 ssh2；测试注入桩） |

## 部署链路（D5）

```
① 探测   node -v / uname -m / ldd --version（glibc < 2.28 明确报错不静默降级）
② 上传   SFTP putFile + sha256 checksum 比对（bundle + 需要时便携运行时 tarball）
③ 启动   setsid nohup node bundle/agent.cjs → 解析 PROXY_READY 拿 token
④ 隧道   ssh2 forwardOut（宿主侧）→ WsManagedTransportChannel 连接
```

## 设计要点

- **部署目录**：`~/.agent-proxy/`（bundle 原子换 + runtimes/v<ver>/ 版本化 + current 符号链接翻转 + state/session.json，升级语义见 host-dual-mode design D10）。
- **便携运行时**：远端无 node 或 < 22.13 时上传 tarball（node 二进制 + node-pty prebuilt）解压至 `~/.agent-proxy/runtimes/v<ver>/`；远端有 node 时只传 bundle + node-pty-only 小包（terminal domain 不降级）；SEA 被否决（不支持原生插件）。
- **退出清理对称**：远端 = WS 断开 → proxy-agent idle/grace → onShutdown → ProcessManager.killAll() → exited。
- **凭据权威在代理端**：FileSecretStore 跑在远端，桌面端仅持 keyRef（secrets 实现既有裁决）。
- **手动路径兼容**：用户手动 `npx proxy-agent` + `ssh -L` 隧道仍可用（部署器不参与）。

## 状态

[implemented]（host-dual-mode 变更，2026-09-07；真实 SSH 目标联调与 esbuild 打包脚本随产品化执行）
