/**
 * Zero Studio 产品级配置类型，对应 `config-ide/ide-config.yaml`。
 *
 * 独立于 `.env`（运行时环境变量）；ide-config.yaml 是静态产品级配置。
 * yaml 结构与接口一一映射，未来可用 `yaml` + `zod` 做 runtime 校验。
 */

/** 代码库索引配置 */
export interface IdeIndexingConfig {
  enabled: boolean;
  backend: "sqlite-vec" | "lancedb" | "qdrant";
  dbPath: string;
  embedding: {
    provider: "openai" | "local" | "ollama";
    model: string;
    baseUrl: string;
    /** BREAKING（2.4 收敛）：原明文 apiKey 字段已移除；改为 agent-secrets store 引用（如 "model.embedding.key"），消费方经 store.get 取值 */
    keyRef: string;
    dimensions: number;
    batchSize: number;
  };
  chunker: {
    maxChunkSize: number;
    minChunkSize: number;
    overlapLines: number;
    languageStrategies: Record<string, "function-aware" | "line-based">;
  };
  excludeGlobs: string[];
}

/** LSP 服务器配置 */
export interface IdeLspServerConfig {
  command: string;
  args: string[];
  languages: string[];
  initializationOptions: Record<string, unknown>;
}

export interface IdeLspConfig {
  servers: Record<string, IdeLspServerConfig>;
  diagnosticDebounce: number;
}

/** Tab 补全配置 */
export interface IdeCompletionConfig {
  enabled: boolean;
  delay: number;
  maxLines: number;
  timeout: number;
  minPrefixLength: number;
  /**
   * FIM 语义（2.11 重定义）：true = 补全 prompt 包含 suffix + 光标标记指令
   * （chat 模拟 FIM）；false = 仅 prefix。非真 FIM（/v1/completions suffix
   * 端点）——真 FIM 待网关 spike 后作为增强。
   */
  fimMode: boolean;
}

/** Composer 配置 */
export interface IdeComposerConfig {
  maxParallelAgents: number;
  stepTimeout: number;
  autoAcceptLowRisk: boolean;
}

/** Chat 上下文配置 */
export interface IdeChatContextConfig {
  maxFileContexts: number;
  maxContextTokens: number;
  autoIncludeOpenFile: boolean;
  autoIncludeDiagnostics: boolean;
}

/**
 * @deprecated IDE 产品契约已迁移到 `products/code-studio/contract`（1.1 目录改名）。
 * IDE 产品级配置，对应 config-ide/ide-config.yaml。
 */
export interface IdeConfig {
  indexing: IdeIndexingConfig;
  lsp: IdeLspConfig;
  completion: IdeCompletionConfig;
  composer: IdeComposerConfig;
  chatContext: IdeChatContextConfig;
}
