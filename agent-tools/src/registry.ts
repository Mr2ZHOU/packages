import type { Tool } from "@zero/agent-types";
import type { ToolProvider, ToolDescriptor, ToolFactoryCtx } from "./provider.js";
import { logEntry } from "./shared/event-sink.js";

/**
 * ProviderRegistry —— 集中管理所有 ToolProvider，对外提供统一的"按 name 构造工具"
 * 与"列举所有工具元信息"接口。
 *
 * 查找顺序：按注册顺序遍历 providers，返回第一个非 null 结果。
 * 一般顺序：builtin 在前，cli 在后；这样未来若 cli yaml 同名也不会覆盖内置工具。
 */
export class ProviderRegistry {
  private providers: ToolProvider[] = [];

  /** 注册 provider；id 重复时仅 warn 不阻塞。链式调用返回 this。 */
  register(provider: ToolProvider): this {
    if (this.providers.some((p) => p.id === provider.id)) {
      logEntry("warn", "ProviderRegistry", `provider id '${provider.id}' is registered twice; latest one will run last`);
    }
    this.providers.push(provider);
    return this;
  }

  /** 按 name 构造一个新的工具实例；找不到返回 null */
  build(name: string, ctx: ToolFactoryCtx): Tool | null {
    for (const p of this.providers) {
      const t = p.build(name, ctx);
      if (t) {
        return t;
      }
    }
    return null;
  }

  /** 列出所有 provider 的所有工具元信息（按 provider 注册顺序拼接） */
  listAll(): ToolDescriptor[] {
    const out: ToolDescriptor[] = [];
    for (const p of this.providers) {
      try {
        out.push(...p.list());
      } catch (e) {
        logEntry("warn", "ProviderRegistry", `provider '${p.id}'.list() failed: ${e}`);
      }
    }
    return out;
  }

  /** 已注册的全部工具名（按出现顺序去重） */
  listKnownToolNames(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const d of this.listAll()) {
      if (seen.has(d.name)) continue;
      seen.add(d.name);
      out.push(d.name);
    }
    return out;
  }

  /** 热重载所有支持 reload 的 provider */
  reloadAll(): void {
    for (const p of this.providers) {
      if (typeof p.reload === "function") {
        try {
          p.reload();
        } catch (e) {
          logEntry("warn", "ProviderRegistry", `provider '${p.id}'.reload() failed: ${e}`);
        }
      }
    }
  }

  /** 按 id 取 provider（用于路由需要直接操作特定 provider 的场景） */
  getProvider(id: string): ToolProvider | undefined {
    return this.providers.find((p) => p.id === id);
  }
}
