import { logEntry } from "../shared/event-sink.js";
export interface WebSearchHit {
  title: string;
  url: string;
  content: string;
}

export interface WebSearchEngineOptions {
  /** 可选：自建 SearXNG 实例根 URL（开源元搜索，如 http://127.0.0.1:8080） */
  searxngUrl?: string;
  /** 可选：Google Custom Search JSON API Key（与 googleCseCx 同时配置时优先使用） */
  googleCseApiKey?: string;
  /** 可选：Google Programmable Search Engine ID（cx） */
  googleCseCx?: string;
  fetchImpl?: typeof fetch;
}

const DEFAULT_UA =
  "Mozilla/5.0 (compatible; Zero/1.0; +https://github.com/) AppleWebKit/537.36 (KHTML, like Gecko)";

/** 更接近真实浏览器的 UA，用于 Google HTML 抓取 */
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function stripHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&ensp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function decodeGoogleUrl(href: string): string {
  try {
    if (href.startsWith("/url?")) {
      const url = new URL(href, "https://www.google.com");
      const q = url.searchParams.get("q");
      if (q) return decodeURIComponent(q);
    }
    if (href.startsWith("http://") || href.startsWith("https://")) {
      return href;
    }
  } catch {
    /* fall through */
  }
  return href;
}

function isGoogleBlocked(html: string): boolean {
  return /enablejs|unusual traffic|recaptcha|captcha-form|consent\.google/i.test(html);
}

function decodeDdgRedirect(href: string): string {
  try {
    const url = new URL(href, "https://duckduckgo.com");
    const uddg = url.searchParams.get("uddg");
    if (uddg) return decodeURIComponent(uddg);
    return url.toString();
  } catch {
    return href;
  }
}

/** DuckDuckGo HTML 结果页解析（无需 API Key） */
export async function searchDuckDuckGo(
  query: string,
  max: number,
  fetchImpl: typeof fetch = fetch,
): Promise<WebSearchHit[]> {
  const response = await fetchImpl("https://html.duckduckgo.com/html/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": DEFAULT_UA,
      Accept: "text/html",
    },
    body: new URLSearchParams({ q: query, kl: "cn-zh" }),
    signal: AbortSignal.timeout(5_000),
  });

  if (!response.ok) {
    throw new Error(`DuckDuckGo HTTP ${response.status}`);
  }

  const html = await response.text();
  const results: WebSearchHit[] = [];
  const blockRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<td[^>]*class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/td>)/gi;

  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(html)) !== null && results.length < max) {
    const href = decodeDdgRedirect(match[1] ?? "");
    const title = stripHtml(match[2] ?? "");
    const snippet = stripHtml(match[3] ?? match[4] ?? "");
    if (!title || !href) continue;
    results.push({
      title,
      url: href,
      content: snippet.slice(0, 500),
    });
  }

  // 备用：仅匹配标题链接
  if (results.length === 0) {
    const linkRe =
      /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let link: RegExpExecArray | null;
    while ((link = linkRe.exec(html)) !== null && results.length < max) {
      const href = decodeDdgRedirect(link[1] ?? "");
      const title = stripHtml(link[2] ?? "");
      if (!title || !href) continue;
      results.push({ title, url: href, content: "" });
    }
  }

  return results;
}

/** Bing HTML 结果页解析（国内网络友好，无需 API Key） */
export async function searchBing(
  query: string,
  max: number,
  fetchImpl: typeof fetch = fetch,
  host = "https://cn.bing.com",
): Promise<WebSearchHit[]> {
  const root = host.replace(/\/+$/, "");
  const response = await fetchImpl(`${root}/search?${new URLSearchParams({ q: query })}`, {
    headers: {
      "User-Agent": DEFAULT_UA,
      Accept: "text/html",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Bing HTTP ${response.status}`);
  }

  const html = await response.text();
  const results: WebSearchHit[] = [];
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/gi;

  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(html)) !== null && results.length < max) {
    const chunk = block[0] ?? "";
    const link =
      chunk.match(/<a[^>]*class="[^"]*tilk[^"]*"[^>]*href="(https?:\/\/[^"]+)"/i) ??
      chunk.match(/<h2[^>]*>\s*<a[^>]*href="(https?:\/\/[^"]+)"/i);
    if (!link) continue;

    const url = link[1] ?? "";
    if (!url || url.includes("bing.com/ck/") || url.includes("microsoft.com")) continue;

    const titleMatch =
      chunk.match(/<h2[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>\s*<\/h2>/i) ??
      chunk.match(/class="[^"]*tilk[^"]*"[^>]*>[\s\S]*?<strong>([\s\S]*?)<\/strong>/i);
    const title = stripHtml(titleMatch?.[1] ?? "");
    const snippetMatch =
      chunk.match(/class="b_caption"[\s\S]*?<p>([\s\S]*?)<\/p>/i) ??
      chunk.match(/class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\//i);
    const content = stripHtml(snippetMatch?.[1] ?? "").slice(0, 500);
    if (!title && !url) continue;
    results.push({ title: title || url, url, content });
  }

  return results;
}

/** Google Custom Search JSON API（需 API Key + cx） */
export async function searchGoogleCse(
  apiKey: string,
  cx: string,
  query: string,
  max: number,
  fetchImpl: typeof fetch = fetch,
): Promise<WebSearchHit[]> {
  const url = `https://www.googleapis.com/customsearch/v1?${new URLSearchParams({
    key: apiKey,
    cx,
    q: query,
    num: String(Math.min(Math.max(max, 1), 10)),
    hl: "zh-CN",
  })}`;

  const response = await fetchImpl(url, {
    headers: { "User-Agent": DEFAULT_UA, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Google CSE HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    items?: Array<{ title?: string; link?: string; snippet?: string }>;
  };

  return (data.items ?? [])
    .slice(0, max)
    .map((r) => ({
      title: String(r.title ?? "").trim(),
      url: String(r.link ?? "").trim(),
      content: String(r.snippet ?? "").slice(0, 500),
    }))
    .filter((r) => r.title && r.url);
}

/** Google HTML 结果页解析（无需 API Key，可能被反爬拦截） */
export async function searchGoogleHtml(
  query: string,
  max: number,
  fetchImpl: typeof fetch = fetch,
): Promise<WebSearchHit[]> {
  const url = `https://www.google.com/search?${new URLSearchParams({
    q: query,
    hl: "zh-CN",
    num: String(Math.min(Math.max(max, 1), 10)),
  })}`;

  const response = await fetchImpl(url, {
    headers: {
      "User-Agent": CHROME_UA,
      Accept: "text/html",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Google HTTP ${response.status}`);
  }

  const html = await response.text();
  if (isGoogleBlocked(html)) {
    throw new Error("Google blocked automated search");
  }

  const results: WebSearchHit[] = [];
  const seen = new Set<string>();

  const titleLinkRe =
    /<a[^>]+href="(\/url\?q=[^"#]+|https?:\/\/[^"#]+)"[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/gi;

  let match: RegExpExecArray | null;
  while ((match = titleLinkRe.exec(html)) !== null && results.length < max) {
    const rawHref = match[1] ?? "";
    const href = decodeGoogleUrl(rawHref);
    if (!href || href.includes("google.com/") || seen.has(href)) continue;
    const title = stripHtml(match[2] ?? "");
    if (!title) continue;

    seen.add(href);
    const start = Math.max(0, (match.index ?? 0) - 200);
    const chunk = html.slice(start, (match.index ?? 0) + 800);
    const snippetMatch =
      chunk.match(/class="[^"]*(?:VwiC3b|IsZvec|MUxGbd)[^"]*"[^>]*>([\s\S]*?)<\//i) ??
      chunk.match(/class="[^"]*BNeawe[^"]*"[^>]*>([\s\S]*?)<\//i);
    const content = stripHtml(snippetMatch?.[1] ?? "").slice(0, 500);

    results.push({ title, url: href, content });
  }

  return results;
}

/** SearXNG JSON API（可选，需自建实例） */
export async function searchSearxng(
  baseUrl: string,
  query: string,
  max: number,
  fetchImpl: typeof fetch = fetch,
): Promise<WebSearchHit[]> {
  const root = baseUrl.replace(/\/+$/, "");
  const url = `${root}/search?${new URLSearchParams({
    q: query,
    format: "json",
    language: "zh-CN",
  }).toString()}`;

  const response = await fetchImpl(url, {
    headers: { "User-Agent": DEFAULT_UA, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`SearXNG HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };

  return (data.results ?? [])
    .slice(0, max)
    .map((r) => ({
      title: String(r.title ?? "").trim(),
      url: String(r.url ?? "").trim(),
      content: String(r.content ?? "").slice(0, 500),
    }))
    .filter((r) => r.title && r.url);
}

export async function runWebSearch(
  query: string,
  max: number,
  opts: WebSearchEngineOptions = {},
): Promise<{ results: WebSearchHit[]; engine: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const limit = Math.min(Math.max(max, 1), 10);

  if (opts.searxngUrl?.trim()) {
    try {
      const results = await searchSearxng(opts.searxngUrl.trim(), query, limit, fetchImpl);
      if (results.length > 0) {
        return { results, engine: "searxng" };
      }
    } catch (err) {
      logEntry("warn", "web_search", "SearXNG failed, falling back", { error: String(err) });
    }
  }

  const cseKey = opts.googleCseApiKey?.trim();
  const cseCx = opts.googleCseCx?.trim();
  if (cseKey && cseCx) {
    try {
      const results = await searchGoogleCse(cseKey, cseCx, query, limit, fetchImpl);
      if (results.length > 0) {
        return { results, engine: "google_cse" };
      }
    } catch (err) {
      logEntry("warn", "web_search", "Google CSE failed, falling back", { error: String(err) });
    }
  }

  try {
    const google = await searchGoogleHtml(query, limit, fetchImpl);
    if (google.length > 0) {
      return { results: google, engine: "google" };
    }
  } catch (err) {
    logEntry("warn", "web_search", "Google HTML failed, falling back", { error: String(err) });
  }

  try {
    const ddg = await searchDuckDuckGo(query, limit, fetchImpl);
    if (ddg.length > 0) {
      return { results: ddg, engine: "duckduckgo" };
    }
  } catch (err) {
    logEntry("warn", "web_search", "DuckDuckGo failed, falling back to Bing", { error: String(err) });
  }

  const bing = await searchBing(query, limit, fetchImpl);
  return { results: bing, engine: "bing" };
}
