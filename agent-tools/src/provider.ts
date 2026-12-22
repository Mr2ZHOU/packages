import type { Tool } from "@zero/agent-types";

/**
 * Tool 构造期上下文（与 provider-agnostic 的最小集合）。
 *
 * 包内 provider/工具一律基于本上下文构造，**不**依赖任何 Zero 业务对象
 * （vault / comfy 等业务专属上下文由 src/ 端的 provider 自行定义）。
 */
export interface ToolFactoryCtx {
  /**
   * 业务可附加任意键；包内工具不读，仅供 src/ 自定义 provider 透传使用。
   * 例：src/tools/providers/vault-provider.ts 会从 ctx.vault 取 Vault 实例。
   */
  [key: string]: unknown;
}

/**
 * 一个工具的元信息（轻量、可序列化）。用于 UI 列表、系统提示注入摘要等。
 */
export interface ToolDescriptor {
  /** 工具 name（LLM 看到的 tool_use name；ProviderRegistry 内唯一） */
  name: string;
  /** 一句话描述（多行时第一行） */
  description: string;
  /** 来源 provider 的 id，如 "builtin" / "cli" / "vault" / "comfy" */
  provider: string;
  /** 可选：input schema（与 Tool.definition.input_schema 一致） */
  paramsSchema?: unknown;
  /** 可选：来源文件 / 二进制位置，便于排查 */
  source?: string;
}

/**
 * 「工具来源」抽象层。
 *
 * 设计目的：把"工具有哪些"和"工具是什么"完全解耦——
 *   - 调用方（factory / runtime / API 路由）只依赖本接口；
 *   - 各 provider（内置 / CLI yaml / vault / comfy / MCP 等）各自实现一个文件；
 *   - 新增 provider 只需写新文件 + 在 registry 注册一行。
 */
export interface ToolProvider {
  /** Provider 唯一 id，会写入 ToolDescriptor.provider；推荐 kebab-case 短词 */
  readonly id: string;

  /** 列出本 provider 当前已知的全部工具元信息（不构造实例） */
  list(): ToolDescriptor[];

  /**
   * 按 name 构造一个新的 Tool 实例。
   * - 若本 provider 不认识此 name，返回 null（让 Registry 询问下一个 provider）。
   * - 构造失败应该返回 null 并打日志，而不是 throw。
   */
  build(name: string, ctx: ToolFactoryCtx): Tool | null;

  /**
   * 可选：热重载（用于 CliProvider 监听 yaml 文件变化等场景）。
   * Registry.reloadAll() 会忽略不实现此方法的 provider。
   */
  reload?(): void;
}
