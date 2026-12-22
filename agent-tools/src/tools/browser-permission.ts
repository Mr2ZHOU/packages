import {
  getBrowserPermissionGate,
  type BrowserActionClass,
  type BrowserBatchCheckInput,
} from "@zero/agent-types";
import type { ToolFactoryCtx } from "../provider.js";
import type { BrowserService } from "../browser/types.js";

export function originFromUrl(url: string | undefined): string {
  if (!url) return "unknown";
  try {
    const u = new URL(url);
    // file:///E:/... has empty hostname — stabilize so permission session keys work
    if (u.protocol === "file:") {
      return "file://local";
    }
    return `${u.protocol}//${u.hostname.toLowerCase()}`;
  } catch {
    return "unknown";
  }
}

export async function resolveTabOrigin(
  svc: BrowserService,
  tabId?: string,
): Promise<{ origin: string; url?: string; title?: string; tabId?: string }> {
  if (!svc.getTab) {
    return { origin: "unknown", tabId };
  }
  const tab = await svc.getTab(tabId);
  const url = tab.url;
  return {
    origin: originFromUrl(url),
    url,
    title: tab.title,
    tabId: tab.tabId ?? tabId,
  };
}

export async function gateBrowserWrite(
  ctx: ToolFactoryCtx | undefined,
  batch: BrowserBatchCheckInput,
): Promise<{ allowed: boolean; reason?: string }> {
  const gate = getBrowserPermissionGate(ctx as Record<string, unknown> | undefined);
  if (!gate) {
    // No gate injected → allow (Web / tests without Desktop permission UI)
    return { allowed: true };
  }
  const result = await gate.check(batch);
  if (result.decision === "deny") {
    return { allowed: false, reason: result.reason || "denied by user" };
  }
  return { allowed: true };
}

export function firstSelectorFromActions(
  actions: Array<{ type?: string; selector?: string }>,
): string | undefined {
  for (const a of actions) {
    if ((a.type === "click" || a.type === "type") && a.selector) return a.selector;
  }
  return undefined;
}

export function shortSelector(selector: string, max = 48): string {
  const s = selector.trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Human label for a CSS selector (quiz options, agree checkbox, submit, etc.). */
export function describeSelector(selector: string): string {
  const s = selector.trim();
  const name = s.match(/\[name=["']([^"']+)["']\]/i)?.[1];
  const value = s.match(/\[value=["']([^"']+)["']\]/i)?.[1];
  const id = s.match(/#([\w-]+)/)?.[1];
  if (name && value) {
    const q = name.match(/^q(\d+)$/i);
    if (q) return `选择第${q[1]}题 · ${value}`;
    return `选择 ${name} = ${value}`;
  }
  if (id) {
    if (/agree|policy|consent|tos|terms/i.test(id)) return `勾选确认框 #${id}`;
    if (/submit|btn|button/i.test(id)) return `点击提交按钮 #${id}`;
    // Common form field ids → clearer fill/focus hints when clicked
    if (/name|email|phone|department|topic|notes|employee/i.test(id)) {
      return `操作字段 #${id}`;
    }
    return `点击 #${id}`;
  }
  if (/button|submit|input\s*\[\s*type\s*=\s*["']submit/i.test(s)) {
    return `点击按钮 ${shortSelector(s, 56)}`;
  }
  return `点击 ${shortSelector(s, 72)}`;
}

export function highlightTargetsFromActions(
  actions: Array<{ type?: string; selector?: string; ref?: string; text?: string; key?: string; ms?: number }>,
): Array<{ selector: string; label: string }> {
  const out: Array<{ selector: string; label: string }> = [];
  for (const a of actions) {
    if (a.type === "click" && (a.selector || a.ref)) {
      const target = a.selector || `[data-zero-ref="${a.ref}"]`;
      out.push({ selector: target, label: a.ref ? `点击元素 [${a.ref}]` : describeSelector(target) });
    } else if (a.type === "type" && (a.selector || a.ref)) {
      const text = String(a.text ?? "").slice(0, 40);
      const targetLabel = a.ref ? `[${a.ref}]` : shortSelector(a.selector!, 36);
      out.push({
        selector: a.selector || `[data-zero-ref="${a.ref}"]`,
        label: text
          ? `填写「${text}」→ ${targetLabel}`
          : `填写 ${targetLabel}`,
      });
    } else if (a.type === "press" && a.key) {
      out.push({ selector: "", label: `按键 ${a.key}` });
    } else if (a.type === "scroll") {
      out.push({ selector: a.selector || "", label: "滚动页面" });
    } else if (a.type === "wait") {
      out.push({ selector: a.selector || "", label: `等待 ${a.ms ?? 0}ms` });
    }
  }
  return out.slice(0, 24);
}

export function actionPreviewLines(
  actions: Array<{ type?: string; selector?: string; ref?: string; text?: string; key?: string; ms?: number }>,
): string[] {
  const labels = highlightTargetsFromActions(actions).map((t) => t.label);
  return labels.length ? labels : ["操作页面"];
}

/**
 * Best-effort parse of browser_eval JS so approval UI can show concrete
 * clicks/fills instead of a raw code snippet.
 */
export function highlightTargetsFromEval(
  expression: string,
): Array<{ selector: string; label: string }> {
  const expr = String(expression || "");
  const found: Array<{ selector: string; label: string }> = [];
  const seen = new Set<string>();

  const push = (selector: string) => {
    const s = selector.trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    found.push({ selector: s, label: describeSelector(s) });
  };

  const qsRe = /querySelector(?:All)?\s*\(\s*(['"])((?:\\.|(?!\1).)*)\1/g;
  let m: RegExpExecArray | null;
  while ((m = qsRe.exec(expr))) {
    push(m[2]!.replace(/\\(['"])/g, "$1"));
  }

  const idRe = /getElementById\s*\(\s*(['"])((?:\\.|(?!\1).)*)\1/g;
  while ((m = idRe.exec(expr))) {
    push(`#${m[2]!.replace(/\\(['"])/g, "$1")}`);
  }

  // Fallback: name+value pairs appearing in the script even if assigned via variables
  const attrRe =
    /\[name\s*=\s*["']([^"']+)["']\]\s*\[value\s*=\s*["']([^"']+)["']\]/gi;
  while ((m = attrRe.exec(expr))) {
    push(`input[name="${m[1]}"][value="${m[2]}"]`);
  }

  // #id string literals commonly used for agree/submit
  const hashRe = /['"](#[\w-]+)['"]/g;
  while ((m = hashRe.exec(expr))) {
    push(m[1]!);
  }

  if (found.length > 0) return found.slice(0, 24);

  const comments = [...expr.matchAll(/\/\/\s*([^\n]{3,100})/g)]
    .map((x) => x[1]!.trim())
    .filter(Boolean);
  if (comments.length > 0) {
    return comments.slice(0, 8).map((c) => ({ selector: "", label: c }));
  }

  return [
    {
      selector: "",
      label: "执行页面脚本（未能解析具体选项，请对照页面确认）",
    },
  ];
}

export function evalPreviewLines(expression: string): string[] {
  return highlightTargetsFromEval(expression).map((t) => t.label);
}

export function actionClassList(classes: BrowserActionClass[]): BrowserActionClass[] {
  return [...new Set(classes)];
}
