/**
 * frontmatter 解析与序列化（gray-matter 包装）。
 *
 * 从 `src/vault/frontmatter.ts` 抽出，使各种"配置型 markdown 文件"（AGENT.md / SKILL.md /
 * rule.md / command.md）都能跨包使用同一份解析逻辑，避免重复实现。
 */
import matter from "gray-matter";
import { stringify } from "yaml";

export interface ParsedFile {
  frontmatter: Record<string, unknown>;
  content: string;
}

export function parseFile(raw: string): ParsedFile {
  const { data, content } = matter(raw);
  return { frontmatter: data as Record<string, unknown>, content: content.trim() };
}

export function serializeFile(frontmatter: Record<string, unknown>, content: string): string {
  const fm = stringify(frontmatter).trim();
  return `---\n${fm}\n---\n\n${content.trim()}\n`;
}
