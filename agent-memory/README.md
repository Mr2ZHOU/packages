# @zero/agent-memory

## 职责

Agent 记忆引擎：存储、检索、置信度、冲突与遗忘。扁平记录模型（`MemoryRecord.content` 为正文，结构化编码由 `./content` 子路径约定），实现后端为 `FileMemoryEngine`（单 JSON 文件）；SQLite 后端留接口位（随 2.13 Electron 侧 node:sqlite spike 后再议）。

## 核心接口

| 导出 | 说明 |
|------|------|
| `MemoryRecord` | 记忆条目（content / tags / confidence 0-1 / scopeKey 隔离键） |
| `MemoryQueryInput` | 检索输入（text / tags / scopeKey / limit / minConfidence） |
| `ScoredMemory` | 检索结果（score 0-1 + matchReason：keyword / custom 等） |
| `MemoryWriteOptions` | 写入选项（supersedeId 覆盖旧记忆 / tags / confidence / scopeKey） |
| `MemoryEngine` | 统一入口：write / search / get / list / correct / forget / decay / formatForPrompt |
| `FileMemoryEngine` | 单 JSON 文件后端实现（缺省 `~/.zero/memory.json`，原子写） |
| `./content` | episodic/entity 编码约定：`EpisodicContent` / `EntityContent` / `parseMemoryContent` / `encodeEpisodic` / `encodeEntity` / `mergeEntity` |
| `./stats` | `getStats(engine)` + `MemoryEngineStats`（派生聚合，不进契约） |

## 设计要点

- **与 agent-knowledge 的区别**：记忆是「系统积累的经验」，需要置信度与可修正性；知识库是「用户提供的事实」，需要来源、版本、引用与权限。
- **scopeKey 命名规范三族**：`project:<id>`（项目隔离，缺省主体）/ `session:<id>`（会话级临时）/ `global`（跨项目用户偏好等；缺省值）。scope 隔离在引擎层强制，search/list 不跨 scope 返回。
- **混合检索**：`score = 0.5·kw + 0.2·recency + 0.3·confidence`（权重构造可调）。kw：content 子串命中 1.0 / tag 精确命中 0.9 / 均不中不返回；recency：`exp(-ageDays/30)`。vector 检索经构造参数 `scorer` 注入（与内置评分取 max，matchReason=custom）——embedding 服务归 2.6 knowledge，本包不依赖。
- **置信度衰减**：`decay(factor)` 乘法衰减 + floor 0.05（不归零，留复活余地）；entity 类（编码 type=entity 或 tags 含 `persistent`）豁免——用户偏好是事实不是经验。`maybeDecay(factor)` 24h 节流 helper，宿主启动时顺手调一次（2.13 前无周期调度方）。
- **touchOnRead**（默认开）：search 命中 confidence +0.05（cap 1.0）——使用即强化；构造参数可关（单测验证纯读语义）。
- **correct 语义**：写新更正记录（supersedeId = 旧 id，继承 scopeKey），旧记录 confidence ×0.5，返回新记录。被 supersede 的记录不再被 search 返回。
- **entity merge 语义**：`mergeEntity(旧content, patch)` → `write(supersedeId=旧id)`，替代旧 MemoryManager.updateEntityAttributes。
- **编码约定**：结构化记忆以 JSON 存入 content（带 `type` 判别字段）；裸文本合法（formatForPrompt 按 insights 降级渲染）；`parseMemoryContent` 对非法输入返回 null。
- **原子写与 fail-fast**：tmp + rename 原子写；损坏文件显式报错不静默清空（新实例加载时触发）。
- **跨会话交接**：旧 SessionHandoffManager 已删除（agent-runtime TaskCheckpoint 替代其核心职责）；交接语义 = 会话结束时 `write(lessons, { scopeKey: "project:<id>", tags: ["handoff","lesson"] })`，新会话开始时 `search({ text: "handoff", scopeKey })` + `formatForPrompt(..., "insights")`。

## 非目标

- SQLite 后端实现（node:sqlite 本机 Node 24 已验证，Electron 侧待 2.13 spike）
- vector/embedding 检索内置（归 2.6 knowledge；本包只留 scorer 注入点）
- 记忆写入脱敏（本地私有存储 `~/.zero/`，目录权限兜底）
- 跨设备同步 / 记忆管理 UI（2.13 宿主范围；list() 已支撑其数据面）

## 状态

[implemented]（FileMemoryEngine + 混合检索 + 衰减 + content/stats 子路径；SQLite 后端随 2.13 spike 后再议）

## 依赖

- 无 runtime 依赖（Node 内置 fs/crypto 即可）
