# @zero/agent-knowledge

## 职责

文档知识库：管理「用户提供的事实」——来源、版本、引用。摄取管线、chunking、embedding、混合检索与引用已实现（`SqliteKnowledgeBase`）。

## 核心接口

| 导出 | 说明 |
|------|------|
| `KnowledgeSourceKind` | 来源类型：file / url / connector / manual |
| `KnowledgeSource` | 来源（origin + version hash/时间，用于增量摄取跳过） |
| `KnowledgeChunk` | 分块（原文位置 startOffset/endOffset，用于引用跳转；可选 embedding） |
| `KnowledgeSearchInput` | 检索输入（mode：keyword / vector / **hybrid**；minScore 阈值过滤） |
| `KnowledgeCitation` | 引用（sourceId + chunkId + score + snippet + location） |
| `IngestionResult` | 摄取结果（chunkCount / skipped：内容未变化时跳过） |
| `IngestionOptions` | 摄取选项（chunk 大小/overlap 覆盖；`embedding: false` 纯 keyword 摄取） |
| `EmbeddingProvider` | 文本向量化抽象（embed + dimensions + modelId） |
| `KnowledgeBase` | 统一入口：ingest / search / removeSource / listSources / getChunk |

## 实现

| 导出 | 说明 |
|------|------|
| `SqliteKnowledgeBase` | node:sqlite 单文件后端（WAL），完整契约实现 |
| `OpenAiCompatibleEmbedder` | OpenAI 兼容 `/v1/embeddings` 客户端（keyRef 经 agent-secrets 取值） |
| `HashEmbedder` | 确定性 hash 向量（测试/离线用，零网络） |

## 设计要点

- **与 agent-memory 的区别**：知识库内容来自用户显式提供，必须可溯源（citation）；记忆是系统积累的，可衰减可修正。
- **来源版本化**：同 `sourceId` 重复 ingest 时按 version（sha256）判断——相同跳过（`skipped: true`），变化则**事务内 replace**（删旧 chunk 插新，检索侧永不看到半新半旧）。
- **引用返回**：search 结果带 chunk 级引用（含 `location` 供跳转），`getChunk(chunkId)` 展开到原文。
- **混合检索**：FTS5 trigram（keyword 路）+ 预归一化向量点积（vector 路）→ RRF（k=60）融合。
- **短查询降级矩阵**（trigram 需 ≥3 字符）：

  | 查询长度 × 模式 | keyword | hybrid（默认） |
  |---|---|---|
  | ≥3 字符 | FTS5 MATCH（bm25） | FTS5 + 向量 → RRF |
  | <3 字符 | LIKE 兜底（同分并列） | 降级 vector-only |

- **维度 fail-closed**：chunks 记录 dim + model；查询向量维度不匹配时拒绝 vector/hybrid 检索并提示重建（不静默返回空）。
- **EmbeddingProvider 三层分工**：ModelRegistry（2.7）管选型、EmbeddingProvider 管协议执行、KnowledgeBase 管检索编排——与 `AgentRunner` 先例同构。2.5 memory 可用结构化类型复用，零包依赖。
- **score 语义**：hybrid 模式下 score 为 RRF 归一化值，仅作排序用，非语义相似度；需要语义分数用 vector 单模式。

## 状态

[implemented] —— node:sqlite 后端 + 摄取管线 + 混合检索 + EmbeddingProvider（见 agent-knowledge-impl 变更）。ANN 索引未实现（10k chunk 暴力扫描 60ms，量级到 100k+ 再引入，接口不变）。

## 消费方接线指引

- **zero ContentStudio（2.12）**：`new SqliteKnowledgeBase({ dbPath, embedder })` 注入宿主
- **code-studio CodeIndexService（2.11）**：向量原语（chunker/vector-index）模块可独立 import，复用程度由 2.11 自行决定
- **agent-memory（2.5）**：`EmbeddingProvider` 结构化类型复用（`interface TextEmbedder { embed(texts): Promise<number[][]> }`），宿主注入同一实例

## 依赖

- 无 runtime 依赖（node:sqlite 为 Node 22.13+/24 内置；fetch 为全局）
- 密钥经注入的 `getSecret` 读取（通常接 agent-secrets `store.get`），本包不依赖 secrets 包
