/** Structured result from browser_read tool execution. */
export interface BrowserReadResult {
  success: boolean;
  title?: string;
  text?: string;
  url: string;
  finalUrl?: string;
  engine: "electron" | "chrome-cdp" | "fetch";
  code?:
    | "login_requires_desktop"
    | "login_timeout"
    | "login_cancelled"
    /** Interactive login finished but page still looks like a login wall */
    | "login_incomplete"
    | "ssrf_blocked"
    /** Site unreachable / network / Chromium error page (not a login wall) */
    | "load_failed"
    | "dns_failed"
    | "access_denied"
    | "bridge_unavailable"
    | "headless_no_listener"
    | "login_not_allowed"
    | "tab_unavailable"
    | "login_busy"
    | "eval_failed"
    | "act_failed"
    | "not_available"
    | "navigate_required"
    | "empty_page"
    | "password_blocked"
    | "origin_changed";
  domain?: string;
  truncated?: boolean;
  error?: string;
  tabId?: string;
  live?: boolean;
}

export interface BrowserReadContext {
  /** false when role.canAskUser === false */
  canBrowserLogin: boolean;
  toolUseId?: string;
}

export interface BrowserDomainEntry {
  host: string;
  lastUsedAt: number;
}

/** Bridge silent read response (Desktop). */
export interface BridgeReadResponse {
  ok?: boolean;
  needLogin?: boolean;
  title?: string;
  text?: string;
  finalUrl?: string;
  loginUrl?: string;
  domain?: string;
  error?: string;
  /** 静默读时检测到 persist:zero-web 已有登录 cookie */
  sessionAuthenticated?: boolean;
  tabId?: string;
  live?: boolean;
  code?: string;
}

export type BrowserTabKind = "agent" | "user";

export interface BrowserTabInfo {
  id: string;
  kind: BrowserTabKind;
  url: string;
  title: string;
  loading: boolean;
}

export type BrowserActAction =
  | { type: "click"; selector?: string; ref?: string; x?: number; y?: number }
  | { type: "type"; text: string; selector?: string; ref?: string; clear?: boolean }
  | { type: "press"; key: string }
  | { type: "scroll"; x?: number; y?: number; selector?: string; ref?: string }
  | { type: "wait"; ms?: number; selector?: string; ref?: string; timeoutMs?: number };

export interface BrowserSnapshotElement {
  ref: string;
  role: string;
  tag: string;
  name: string;
  selector?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  href?: string;
  inputType?: string;
}

export interface BrowserSnapshotResult {
  success: boolean;
  engine: "electron" | "chrome-cdp" | "fetch";
  tabId?: string;
  url?: string;
  title?: string;
  snapshotId?: string;
  source?: "cdp" | "dom";
  elements?: BrowserSnapshotElement[];
  textPreview?: string;
  truncated?: boolean;
  code?: BrowserReadResult["code"];
  error?: string;
}

export interface BrowserConsoleEntry {
  level: "error" | "warning" | "exception";
  text: string;
  timestamp: number;
  url?: string;
  line?: number;
}

export interface BrowserNetworkErrorEntry {
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  errorText?: string;
  resourceType?: string;
  durationMs?: number;
  responsePreview?: string;
  timestamp: number;
}

export interface BrowserDiagnosticsOptions {
  clear?: boolean;
  limit?: number;
}

export interface BrowserDiagnosticsResult {
  success: boolean;
  engine: "electron" | "chrome-cdp" | "fetch";
  tabId?: string;
  url?: string;
  cdpAttached?: boolean;
  cdpNote?: string;
  consoleErrors?: BrowserConsoleEntry[];
  networkErrors?: BrowserNetworkErrorEntry[];
  code?: BrowserReadResult["code"];
  error?: string;
}

export interface BrowserOpResult {
  success: boolean;
  engine: "electron" | "chrome-cdp" | "fetch";
  tabId?: string;
  url?: string;
  title?: string;
  loading?: boolean;
  /** eval / act structured payload */
  value?: unknown;
  /** screenshot */
  mime?: string;
  base64?: string;
  tabs?: BrowserTabInfo[];
  code?: BrowserReadResult["code"];
  error?: string;
  truncated?: boolean;
}

export interface BrowserHighlightTarget {
  selector: string;
  label: string;
}

export interface BrowserHighlightOpts {
  action: "set" | "clear" | "flash";
  selector?: string;
  /** Multi-target confirm preview (numbered badges + checklist) */
  targets?: BrowserHighlightTarget[];
  tabId?: string;
  ms?: number;
}

export interface BrowserService {
  read(url: string | undefined, ctx: BrowserReadContext, tabId?: string): Promise<BrowserReadResult>;
  listDomains?(): Promise<BrowserDomainEntry[]>;
  clearDomain?(host: string): Promise<void>;
  /** Automation — Desktop bridge only; fetch backend returns not_available */
  listTabs?(): Promise<BrowserOpResult>;
  openTab?(kind?: "agent"): Promise<BrowserOpResult>;
  closeTab?(tabId: string): Promise<BrowserOpResult>;
  getTab?(tabId?: string): Promise<BrowserOpResult>;
  navigate?(url: string, tabId?: string, waitUntil?: "load" | "domcontentloaded"): Promise<BrowserOpResult>;
  eval?(expression: string, tabId?: string): Promise<BrowserOpResult>;
  screenshot?(tabId?: string): Promise<BrowserOpResult>;
  act?(actions: BrowserActAction[], tabId?: string): Promise<BrowserOpResult>;
  highlight?(opts: BrowserHighlightOpts): Promise<BrowserOpResult>;
  snapshot?(tabId?: string): Promise<BrowserSnapshotResult>;
  diagnostics?(tabId?: string, opts?: BrowserDiagnosticsOptions): Promise<BrowserDiagnosticsResult>;
}

export const BROWSER_TEXT_MAX_BYTES = 512 * 1024;
export const BROWSER_EVAL_MAX_BYTES = 256 * 1024;

export function truncateBrowserText(text: string): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= BROWSER_TEXT_MAX_BYTES) {
    return { text, truncated: false };
  }
  let end = BROWSER_TEXT_MAX_BYTES;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf-8"), truncated: true };
}

export function truncateJsonValue(value: unknown, maxBytes = BROWSER_EVAL_MAX_BYTES): {
  value: unknown;
  truncated: boolean;
} {
  try {
    const raw = JSON.stringify(value);
    if (raw === undefined) return { value: null, truncated: false };
    const buf = Buffer.from(raw, "utf-8");
    if (buf.length <= maxBytes) return { value, truncated: false };
    const clipped = buf.subarray(0, maxBytes).toString("utf-8");
    return { value: clipped, truncated: true };
  } catch {
    const s = String(value);
    if (Buffer.byteLength(s, "utf-8") <= maxBytes) return { value: s, truncated: false };
    return {
      value: Buffer.from(s, "utf-8").subarray(0, maxBytes).toString("utf-8"),
      truncated: true,
    };
  }
}
