# @zero/agent-secrets

## 职责

凭据管理**公共契约与实现**。定义 `SecretStore` 接口与脱敏规则；附带 `FileSecretStore`（加密文件后端）、`createRedactor`（快照式脱敏）、remote-host 推送协议与迁移工具。OS keychain / Electron safeStorage 适配器留接口位（随 2.13 electron-host 立项）。

## 核心接口

| 导出 | 说明 |
|------|------|
| `SecretScope` | 凭据隔离域：global / project / remote-host / connector-account |
| `SecretRef` | 逻辑名引用（key 如 `model.anthropic.key`、`connector.gmail.refresh`） |
| `SecretRecord` | 凭据记录（明文只在内存短暂存在，禁止写日志） |
| `SecretStore` | 读写与刷新：get / set / delete / list / refresh（refresh 返回 null——刷新职责在 connector，刷新后 set 写回） |
| `TokenRefreshResult` | 刷新后的新值与过期时间 |
| `redactSecrets(text, secrets)` | 日志/事件脱敏：把疑似密钥替换为 `[REDACTED]`（纯函数） |
| `FileSecretStore` | 加密文件后端实现（AES-256-GCM + 机器绑定 master key + 原子写 0600） |
| `createRedactor(store)` | 快照式脱敏器：`{ redact(text), reload() }`，可直接赋给 `DefaultPolicyEngineOptions.redact` |
| `pushSecretsToHost` / `handleSecretsPush` | remote-host 凭据推送（宿主侧推送器 / 代理侧 handler） |
| `resolveSkillAuthValue(s)` | SkillAuthEntry 消费辅助：secretRef 优先经 store 取值，明文打 deprecation 警告 |
| `importPlaintextSecrets` | 明文迁移：扫描配置 → 写 store → 输出清理清单（幂等） |

## keyRef 命名规范（三族）

- `model.<provider>.key` — 模型/网关密钥（`model.anthropic.key`、`model.embedding.key`）
- `tool.<tool-id>.<field>` — 工具/技能密钥（`tool.github.token`）
- `connector.<id>.<accountId>.<refresh\|access>` — 连接器 OAuth（2.10 预留）

**非目标（不入 store）**：proxy 会话 token（生命周期随进程）、SSH 凭据（归 ssh-agent）、用户身份登录态（宿主层职责）。

## 设计要点

- **scope 隔离**：`list(scope, qualifier)` 不跨域返回；存储复合键 `scope:qualifier?:key`。
- **master key**：HKDF 机器绑定派生（machine-id → IOPlatformUUID → MachineGuid → boot_id+hostname 回退 → 全缺 fail-closed）。换机/克隆后凭据不可解（特性，防凭据随镜像扩散）。
- **加密文件**：`~/.zero/secrets.enc`（可配），magic+version+nonce+GCM 密文，AAD 绑定头部，原子写，0600。
- **redactor 快照**：明文只在内存快照短暂驻留；store `set`/`delete` 后调 `reload()`（FileSecretStore 的 `onChange` 实现层回调可辅助接线）。
- **remote-host 权威存储在代理端**：桌面端按 `secretRefs` 白名单首次连接推送一次，任务运行期取用不过网络；桌面端不镜像。
- **与 agent-connectors 协同**：连接器 OAuth 凭据通过本包注入，刷新由 connector 执行后 `set` 写回。
- **与 agent-security / agent-observability 协同**：`createRedactor(store)` 接 `DefaultPolicyEngine` 审计脱敏；事件导出前过 redactor。

## 迁移命令

```bash
# dry-run 只输出清单；去掉 --dry-run 写入 store
node dist/import-cli.js --skills <skills目录> [--config <ide-config.yaml>] [--store <路径>] [--dry-run]
```

输出明文位置清单（文件+行号）与建议的 `secretRef`/`keyRef`，配置手工清理后改用引用。

## 状态

[implemented]（FileSecretStore + createRedactor + 推送协议契约 + 迁移命令；keychain/safeStorage 适配器随 2.13）—— 见 agent-secrets-impl 变更。

## 依赖

- 无 runtime 依赖（纯契约包）
