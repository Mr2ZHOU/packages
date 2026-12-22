/** Heuristic login-wall detection shared by fetch and Electron paths. */

const LOGIN_PATH = /\/(login|signin|sign-in|passport|oauth|auth|i\/flow\/login)\b/i;
const LOGIN_TITLE = /登录|登入|sign\s*in|log\s*in|加入\s*x/i;
const MIN_MEANINGFUL_TEXT = 120;

/** 常见强登录墙站点（未登录时正文往往为空或仅为营销文案） */
const KNOWN_LOGIN_WALL_HOSTS = new Set([
  "x.com",
  "twitter.com",
  "mobile.twitter.com",
  "weibo.com",
  "instagram.com",
  "facebook.com",
  "linkedin.com",
]);

const LOGIN_WALL_HTML_HINTS = [
  'data-testid="login"',
  'data-testid="LoginForm"',
  "loginform",
  "sign in to x",
  "log in to x",
  "join x today",
  "don't have an account",
];

/** X 已登录时间线常见标记 */
const TWITTER_TIMELINE_HINTS = [
  'data-testid="tweet"',
  'data-testid="cellInnerDiv"',
  'data-testid="primaryColumn"',
  'data-testid="SideNav_AccountSwitcher"',
];

export function htmlHasTwitterTimeline(html: string): boolean {
  return TWITTER_TIMELINE_HINTS.some((h) => html.includes(h));
}

export function htmlHasTwitterLoginSurface(html: string): boolean {
  const lower = html.toLowerCase();
  if (/data-testid="(?:login|LoginForm|signup)"/i.test(html)) return true;
  return (
    lower.includes("sign in to x") ||
    lower.includes("log in to x") ||
    lower.includes("join x today") ||
    lower.includes("don't have an account")
  );
}

function isTwitterDomain(domain: string | undefined): boolean {
  if (!domain) return false;
  const d = domain.replace(/^www\./, "").toLowerCase();
  return d === "x.com" || d.endsWith(".x.com") || d.includes("twitter.com");
}

export interface LoginHeuristicInput {
  url: string;
  finalUrl?: string;
  title?: string;
  textLength: number;
  html?: string;
  /** persist:zero-web 已有有效 session cookie（Desktop 静默读路径注入） */
  sessionAuthenticated?: boolean;
}

export interface LoginHeuristicResult {
  needLogin: boolean;
  loginUrl?: string;
  domain?: string;
}

export function extractDomain(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

export function isKnownLoginWallHost(domain: string | undefined): boolean {
  if (!domain) return false;
  const d = domain.replace(/^www\./, "").toLowerCase();
  for (const h of KNOWN_LOGIN_WALL_HOSTS) {
    if (d === h || d.endsWith(`.${h}`)) return true;
  }
  return false;
}

function htmlSuggestsLoginWall(html: string): boolean {
  const lower = html.toLowerCase();
  if (lower.includes('type="password"') || lower.includes("type='password'")) return true;
  return LOGIN_WALL_HTML_HINTS.some((h) => lower.includes(h));
}

export function resolveInteractiveLoginUrl(domain: string | undefined, fallbackUrl: string): string {
  if (!domain) return fallbackUrl;
  const d = domain.replace(/^www\./, "").toLowerCase();
  if (d === "x.com" || d.endsWith(".x.com") || d === "twitter.com" || d.endsWith(".twitter.com")) {
    return "https://x.com/i/flow/login";
  }
  if (d === "weibo.com" || d.endsWith(".weibo.com")) {
    return "https://weibo.com/login";
  }
  return fallbackUrl;
}

/** Chromium / Electron network error pages — never treat as login wall. */
export function isBrowserLoadErrorPage(url?: string, title?: string, html?: string): boolean {
  const u = (url || "").toLowerCase();
  if (u.startsWith("chrome-error:") || u.startsWith("chrome://") || u.startsWith("about:neterror")) {
    return true;
  }
  const t = (title || "").toLowerCase();
  if (
    /无法访问|打不开|this site can.?t be reached|err_tunnel|err_connection|err_name_not_resolved|err_timed_out|err_internet|dns_probe/i.test(
      t,
    )
  ) {
    return true;
  }
  const h = (html || "").toLowerCase();
  if (
    h.includes("chrome-error://") ||
    h.includes("err_connection") ||
    h.includes("err_name_not_resolved") ||
    h.includes("err_timed_out") ||
    h.includes("err_tunnel_connection_failed") ||
    h.includes("dns_probe_finished")
  ) {
    return true;
  }
  return false;
}

export function classifyLoginWall(input: LoginHeuristicInput): LoginHeuristicResult {
  const finalUrl = input.finalUrl || input.url;
  const domain = extractDomain(finalUrl);
  const html = input.html || "";

  // 网站无法打开 / 网络异常：交给 load_failed，不要弹登录侧栏
  if (isBrowserLoadErrorPage(finalUrl, input.title, html)) {
    return { needLogin: false, domain };
  }

  if (LOGIN_PATH.test(finalUrl)) {
    return { needLogin: true, loginUrl: resolveInteractiveLoginUrl(domain, finalUrl), domain };
  }
  if (input.title && LOGIN_TITLE.test(input.title)) {
    return { needLogin: true, loginUrl: resolveInteractiveLoginUrl(domain, finalUrl), domain };
  }

  // Desktop 已确认 cookie 登录态：X 不因 SPA 壳层 / Readability 抽不到正文而误判
  if (isTwitterDomain(domain) && input.sessionAuthenticated) {
    if (LOGIN_PATH.test(finalUrl) || htmlHasTwitterLoginSurface(html)) {
      return {
        needLogin: true,
        loginUrl: resolveInteractiveLoginUrl(domain, finalUrl),
        domain,
      };
    }
    return { needLogin: false, domain };
  }

  // 已知强登录墙：正文过短或 HTML 含登录特征 → 需登录
  if (isKnownLoginWallHost(domain)) {
    if (input.textLength < 400 || htmlSuggestsLoginWall(html)) {
      return {
        needLogin: true,
        loginUrl: resolveInteractiveLoginUrl(domain, finalUrl),
        domain,
      };
    }
  }

  // X/Twitter：无时间线内容（仅有导航/营销占位文案）→ 视为未登录
  if (isTwitterDomain(domain)) {
    if (!htmlHasTwitterTimeline(html) || htmlHasTwitterLoginSurface(html)) {
      return {
        needLogin: true,
        loginUrl: resolveInteractiveLoginUrl(domain, finalUrl),
        domain,
      };
    }
  }

  if (input.textLength >= MIN_MEANINGFUL_TEXT) {
    return { needLogin: false, domain };
  }
  if (htmlSuggestsLoginWall(html)) {
    return { needLogin: true, loginUrl: resolveInteractiveLoginUrl(domain, finalUrl), domain };
  }
  // 普通站点正文过短：可能是空页/抽取失败/网络异常，不要当成「需要登录」
  // （强登录墙站点已在上方 isKnownLoginWallHost 分支处理）
  return { needLogin: false, domain };
}
