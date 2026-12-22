import type { Tool } from "@zero/agent-types";
import { runWebSearch, type WebSearchHit } from "./web-search-engine.js";
import { withRetry, isTransientError } from "../shared/retry.js";

/**
 * web_search —— 开源网页搜索（默认 DuckDuckGo / Google / Bing HTML；可选 SearXNG、Google CSE）。
 *
 * 不依赖 Tavily / SerpAPI 等商业 API。可选 `searxngUrl` 指向自建 SearXNG；
 * 可选 `googleCseApiKey` + `googleCseCx` 启用 Google Custom Search JSON API。
 */
export interface CreateWebSearchToolOptions {
  fetchImpl?: typeof fetch;
  /** 自建 SearXNG 根 URL，如 http://127.0.0.1:8080 */
  searxngUrl?: string;
  /** Google Custom Search API Key（与 googleCseCx 同时配置） */
  googleCseApiKey?: string;
  /** Google Programmable Search Engine ID（cx） */
  googleCseCx?: string;
}

export type { WebSearchHit };

export async function executeWebSearch(
  query: string,
  max: number,
  opts: CreateWebSearchToolOptions = {},
): Promise<{ success: boolean; data: { results: WebSearchHit[]; engine?: string } | null; error?: string }> {
  try {
    const trimmed = query.trim();
    if (!trimmed) {
      return { success: false, data: null, error: "query is required" };
    }
    const { results, engine } = await withRetry(
      () => runWebSearch(trimmed, max, {
        searxngUrl: opts.searxngUrl,
        googleCseApiKey: opts.googleCseApiKey,
        googleCseCx: opts.googleCseCx,
        fetchImpl: opts.fetchImpl,
      }),
      {
        maxAttempts: 3,
        backoffMs: 1000,
        backoffMultiplier: 2,
        retryOn: isTransientError,
      },
    );
    return {
      success: true,
      data: {
        engine,
        results: results.map((r) => ({
          title: r.title,
          url: r.url,
          content: r.content,
        })),
      },
    };
  } catch (e) {
    return { success: false, data: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export function createWebSearchTool(opts: CreateWebSearchToolOptions = {}): Tool {
  return {
    definition: {
      name: "web_search",
      description:
        "Search the web using open-source engines (Google / DuckDuckGo / Bing HTML by default; optional self-hosted SearXNG or Google Custom Search API). Returns titles, URLs, and snippets. No third-party API key required unless using Google CSE.",
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          max: { type: "number", description: "Maximum number of results (default: 5, max: 10)" },
        },
        required: ["query"],
      },
    },
    execute: async (params) => {
      const max = Math.min((params.max as number) || 5, 10);
      return executeWebSearch(params.query as string, max, opts);
    },
  };
}
