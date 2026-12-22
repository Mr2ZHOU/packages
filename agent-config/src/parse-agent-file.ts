/**
 * 纯函数：把已读入的 AGENT.md 内容解析为 AgentRole。
 *
 * 不做 I/O、不依赖任何 vault/factory。`src/agents/loader.ts` 的 `parseAgentFile`
 * 现在只负责 fs.readFileSync 后调用本函数。
 */
import path from "node:path";
import type { AgentRole } from "./agent-role.js";
import { parseFile } from "./frontmatter.js";

export interface ParseAgentOptions {
  /** 文件绝对路径，用于 fallback name + source 目录推导 */
  absPath: string;
  /** 是否标记为内置 */
  builtin: boolean;
}

/**
 * 从「AGENT.md 原文」解析出 `AgentRole`。
 *
 * 注意：未做工具白名单校验（不依赖工具注册表），由调用方在 saveAgent 时按需校验。
 */
export function parseAgentFromRaw(raw: string, opts: ParseAgentOptions): AgentRole {
  const { frontmatter, content } = parseFile(raw);
  const name = (frontmatter.name as string) || path.basename(opts.absPath, ".md");
  const displayName = (frontmatter.displayName as string) || name;
  const canDelegate = Boolean(frontmatter.canDelegate);
  const canBeDelegated =
    frontmatter.canBeDelegated === undefined ? !canDelegate : Boolean(frontmatter.canBeDelegated);
  const providerRaw = (frontmatter.provider as string | undefined)?.toLowerCase();
  const provider: AgentRole["provider"] =
    providerRaw === "anthropic"
      ? "anthropic"
      : providerRaw === "openai" || providerRaw === "llamacpp"
        ? "openai"
        : undefined;

  // 透传未知 frontmatter 字段（IDE 扩展字段等），保留在解析产物上。已知 AgentRole
  // 字段不在此列，避免覆盖下方显式解析结果。主产品角色无扩展字段，extension 为空。
  const extension: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(frontmatter)) {
    if (
      k === "name" ||
      k === "displayName" ||
      k === "description" ||
      k === "tools" ||
      k === "skills" ||
      k === "rules" ||
      k === "commands" ||
      k === "canDelegate" ||
      k === "canBeDelegated" ||
      k === "canHandoff" ||
      k === "canAskUser" ||
      k === "order" ||
      k === "provider" ||
      k === "maxRounds" ||
      k === "timeoutMs"
    ) {
      continue;
    }
    extension[k] = v;
  }
  return Object.assign(
    {
      name,
      displayName,
      description: (frontmatter.description as string) || "",
      persona: content,
      tools: toStringArray(frontmatter.tools),
      skills: toStringArray(frontmatter.skills),
      rules: toStringArray(frontmatter.rules),
      commands: toStringArray(frontmatter.commands),
      canDelegate,
      canBeDelegated,
      canHandoff: toStringArray(frontmatter.canHandoff),
      // canAskUser 默认 true：保持升级前行为；只有显式声明 false 才禁用
      canAskUser:
        frontmatter.canAskUser === undefined ? true : Boolean(frontmatter.canAskUser),
      order:
        typeof frontmatter.order === "number" ? (frontmatter.order as number) : Number.MAX_SAFE_INTEGER,
      builtin: opts.builtin,
      source: path.dirname(opts.absPath),
      provider,
      maxRounds:
        typeof frontmatter.maxRounds === "number" ? (frontmatter.maxRounds as number) : undefined,
      timeoutMs:
        typeof frontmatter.timeoutMs === "number" ? (frontmatter.timeoutMs as number) : undefined,
    },
    extension,
  ) as AgentRole;
}

export function toStringArray(v: unknown): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean);
  if (typeof v === "string") return v.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

export function isValidAgentName(name: string): boolean {
  return typeof name === "string" && /^[a-z0-9][a-z0-9-_]{0,40}$/i.test(name);
}
