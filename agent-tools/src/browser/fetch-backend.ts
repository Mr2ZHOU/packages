import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { classifyLoginWall } from "./login-heuristic.js";
import type {
  BrowserActAction,
  BrowserOpResult,
  BrowserReadContext,
  BrowserReadResult,
  BrowserService,
} from "./types.js";
import { truncateBrowserText } from "./types.js";
import { DnsResolveError, UrlGuardError, fetchWithSafeUrl, assertSafeUrl } from "../shared/url-guard.js";

function notAvailable(op: string): BrowserOpResult {
  return {
    success: false,
    engine: "fetch",
    code: "bridge_unavailable",
    error: `${op} requires Zero Desktop browser bridge`,
  };
}

export interface FetchBrowserServiceOptions {
  fetchImpl?: typeof fetch;
  /** Override for tests (skip DNS). Default: assertSafeUrl */
  validateUrl?: (url: string) => Promise<URL>;
}

export function extractReadableFromHtml(
  html: string,
  url: string,
): { title: string; text: string } {
  const { document } = parseHTML(html);
  const reader = new Readability(document as unknown as Document, { charThreshold: 100 });
  const article = reader.parse();
  if (article?.textContent?.trim()) {
    return {
      title: article.title || document.title || "",
      text: article.textContent.trim(),
    };
  }
  const body = document.body?.textContent?.trim() || "";
  return { title: document.title || "", text: body };
}

export class FetchBrowserService implements BrowserService {
  constructor(private opts: FetchBrowserServiceOptions = {}) {}

  private validate(url: string): Promise<URL> {
    return (this.opts.validateUrl ?? assertSafeUrl)(url);
  }

  async read(url: string | undefined, _ctx: BrowserReadContext, _tabId?: string): Promise<BrowserReadResult> {
    if (!url?.trim()) {
      return {
        success: false,
        url: "",
        engine: "fetch",
        code: "load_failed",
        error: "url is required without Desktop browser bridge",
      };
    }
    try {
      await this.validate(url);
      const fetchImpl = this.opts.fetchImpl ?? globalThis.fetch;
      const res = await fetchWithSafeUrl(
        url,
        {},
        { fetchImpl, validateUrl: this.opts.validateUrl ?? assertSafeUrl },
      );
      if (!res.ok) {
        return {
          success: false,
          url,
          engine: "fetch",
          code: res.status === 401 || res.status === 403 ? "access_denied" : "load_failed",
          error: `HTTP ${res.status}`,
        };
      }
      const html = await res.text();
      const finalUrl = res.url || url;
      const { title, text } = extractReadableFromHtml(html, finalUrl);
      const heuristic = classifyLoginWall({
        url,
        finalUrl,
        title,
        textLength: text.length,
        html,
      });
      if (heuristic.needLogin) {
        return {
          success: false,
          url,
          finalUrl,
          engine: "fetch",
          code: "login_requires_desktop",
          domain: heuristic.domain,
          error:
            "此页面需要登录才能阅读（login_requires_desktop）。请使用 Zero Desktop 客户端，在侧栏登录后继续调研。",
        };
      }
      if (text.trim().length < 40) {
        return {
          success: false,
          url,
          finalUrl,
          engine: "fetch",
          code: "empty_page",
          domain: heuristic.domain,
          error: `页面无可读正文（empty_page），不是登录墙。url=${finalUrl}`,
        };
      }
      const { text: clipped, truncated } = truncateBrowserText(text);
      return {
        success: true,
        url,
        finalUrl,
        title,
        text: clipped,
        engine: "fetch",
        domain: heuristic.domain,
        truncated,
      };
    } catch (e) {
      if (e instanceof DnsResolveError) {
        return { success: false, url, engine: "fetch", code: "dns_failed", error: e.message };
      }
      if (e instanceof UrlGuardError) {
        return {
          success: false,
          url,
          engine: "fetch",
          code: "ssrf_blocked",
          error: e.message,
        };
      }
      return {
        success: false,
        url,
        engine: "fetch",
        code: "load_failed",
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  async listTabs(): Promise<BrowserOpResult> {
    return notAvailable("browser_tabs");
  }
  async openTab(): Promise<BrowserOpResult> {
    return notAvailable("browser_tabs");
  }
  async closeTab(): Promise<BrowserOpResult> {
    return notAvailable("browser_tabs");
  }
  async getTab(): Promise<BrowserOpResult> {
    return notAvailable("browser_tabs");
  }
  async navigate(): Promise<BrowserOpResult> {
    return notAvailable("browser_navigate");
  }
  async eval(): Promise<BrowserOpResult> {
    return notAvailable("browser_eval");
  }
  async screenshot(): Promise<BrowserOpResult> {
    return notAvailable("browser_screenshot");
  }
  async act(_actions: BrowserActAction[]): Promise<BrowserOpResult> {
    return notAvailable("browser_act");
  }
}

export function createFetchBrowserService(opts?: FetchBrowserServiceOptions): BrowserService {
  return new FetchBrowserService(opts);
}
