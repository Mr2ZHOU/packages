/**
 * RSS/Atom 连接器 — 零认证 fetch-only 连接器（框架验证夹具）。
 *
 * - capabilities: ["fetch"]；connectorId "rss"，kind "social"（feed 订阅语义）
 * - fetch 解析 feed 的标题/链接/发布时间/内容摘要四字段为 ConnectorItem（kind "post"）
 * - itemId：优先 feed <guid>/<id>；缺失时用链接哈希（去重语义依赖此稳定性）
 * - 游标：最新条目发布时间（ISO）；畸形条目跳过（不致命）
 * - 轻量解析：正则提取（RSS 2.0 <item> / Atom <entry>），只承诺四字段；
 *   畸形 feed 返回空结果不抛错（轮询退避由 registry 处理网络层错误）
 */

import { createHash } from "node:crypto";
import type {
  Connector,
  ConnectorAccount,
  ConnectorFetchInput,
  ConnectorFetchResult,
  ConnectorItem,
} from "../index.js";

export interface RssConnectorOptions {
  /** feed URL（单 feed 连接器；多 feed 用多账户） */
  feedUrl: string;
  /** 注入 fetch（测试用本地 fixture；缺省全局 fetch） */
  fetchImpl?: typeof fetch;
}

interface ParsedEntry {
  guid?: string;
  link?: string;
  title?: string;
  published?: string;
  summary?: string;
}

export class RssConnector implements Connector {
  readonly kind = "social" as const;
  readonly connectorId = "rss";
  readonly capabilities = ["fetch"] as const;

  private readonly feedUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RssConnectorOptions) {
    this.feedUrl = options.feedUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async listAccounts(): Promise<ConnectorAccount[]> {
    return [
      {
        accountId: "default",
        displayName: this.feedUrl,
        scopes: [],
        connectedAt: new Date(0).toISOString(),
      },
    ];
  }

  // 零认证连接器：OAuth 方法为契约必填但语义上不可达
  async beginAuth(): Promise<{ authUrl: string; state: string }> {
    throw new Error("rss connector requires no auth");
  }

  async completeAuth(): Promise<ConnectorAccount> {
    throw new Error("rss connector requires no auth");
  }

  async fetch(input: ConnectorFetchInput): Promise<ConnectorFetchResult> {
    const res = await this.fetchImpl(this.feedUrl);
    if (!res.ok) {
      const err = new Error(`rss fetch failed: HTTP ${res.status}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    const xml = await res.text();
    const entries = parseFeed(xml);

    const items: ConnectorItem[] = [];
    let latest: string | undefined;
    for (const entry of entries) {
      const itemId = entry.guid ?? (entry.link ? hashId(entry.link) : undefined);
      if (!itemId) continue; // 无 guid 且无链接 → 无法稳定标识，跳过
      const occurredAt = entry.published;
      items.push({
        itemId,
        kind: "post",
        title: entry.title,
        payload: {
          link: entry.link,
          summary: entry.summary,
        },
        occurredAt,
      });
      if (occurredAt && (!latest || occurredAt > latest)) latest = occurredAt;
    }

    // 游标推进：仅取比现有游标新的条目时间（registry 去重兜底乱序）
    const prevCursor = input.cursor?.cursor;
    const nextCursor = latest && (!prevCursor || latest > prevCursor) ? latest : prevCursor;

    return {
      items,
      nextCursor: nextCursor
        ? { cursor: nextCursor, updatedAt: new Date().toISOString() }
        : undefined,
      hasMore: false,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 轻量 feed 解析（RSS 2.0 <item> / Atom <entry>；只承诺四字段）
// ─────────────────────────────────────────────────────────────────────────────

export function parseFeed(xml: string): ParsedEntry[] {
  const blocks = [
    ...matchBlocks(xml, "item"),
    ...matchBlocks(xml, "entry"),
  ];
  const entries: ParsedEntry[] = [];
  for (const block of blocks) {
    const guid = firstTag(block, "guid") ?? firstTag(block, "id");
    const link =
      firstTag(block, "link") ?? firstTagAttr(block, "link", "href");
    const title = firstTag(block, "title");
    const published =
      firstTag(block, "pubDate") ??
      firstTag(block, "published") ??
      firstTag(block, "updated");
    const summary =
      firstTag(block, "description") ??
      firstTag(block, "summary") ??
      firstTag(block, "content");
    // 至少要有标题或链接之一才算有效条目
    if (!title && !link) continue;
    entries.push({
      guid: guid ? decodeXml(guid) : undefined,
      link: link ? decodeXml(link) : undefined,
      title: title ? decodeXml(title) : undefined,
      published: normalizeDate(published),
      summary: summary ? decodeXml(stripCdata(summary)).slice(0, 500) : undefined,
    });
  }
  return entries;
}

/** 提取 <tag>…</tag> 块（非贪婪，忽略属性与命名空间前缀） */
function matchBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, "g");
  return [...xml.matchAll(re)].map((m) => m[1]);
}

/** 提取块内首个 <tag>text</tag> 文本 */
function firstTag(block: string, tag: string): string | undefined {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, "i");
  const m = block.match(re);
  return m?.[1]?.trim() || undefined;
}

/** 提取块内首个 <tag href="…"/> 自闭合属性值（Atom link） */
function firstTagAttr(block: string, tag: string, attr: string): string | undefined {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*\\b${attr}=["']([^"']+)["'][^>]*\\/>`, "i");
  const m = block.match(re);
  return m?.[1] || undefined;
}

function stripCdata(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

/** 归一化为 ISO 时间；无法解析返回 undefined（条目仍保留，只是无时间） */
function normalizeDate(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function hashId(link: string): string {
  return createHash("sha256").update(link).digest("hex").slice(0, 16);
}
