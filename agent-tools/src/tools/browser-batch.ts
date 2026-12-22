import type { Tool } from "@zero/agent-types";
import type { BrowserActionClass } from "@zero/agent-types";
import type { ToolFactoryCtx } from "../provider.js";
import type { BrowserActAction, BrowserService } from "../browser/types.js";
import {
  actionClassList,
  actionPreviewLines,
  evalPreviewLines,
  firstSelectorFromActions,
  gateBrowserWrite,
  highlightTargetsFromActions,
  highlightTargetsFromEval,
  originFromUrl,
  resolveTabOrigin,
} from "./browser-permission.js";

const MAX_STEPS = 20;

export type BrowserBatchStep =
  | { op: "navigate"; url: string; waitUntil?: "load" | "domcontentloaded" }
  | { op: "act"; actions: BrowserActAction[] }
  | { op: "eval"; expression: string }
  | { op: "wait"; ms?: number };

function resolveService(svc: BrowserService | (() => BrowserService)): BrowserService {
  return typeof svc === "function" ? svc() : svc;
}

function unavailable() {
  return {
    success: false,
    data: {
      success: false,
      engine: "fetch" as const,
      code: "bridge_unavailable" as const,
      error: "browser_run_batch requires Zero Desktop browser bridge",
    },
  };
}

function stepPreviewLines(step: BrowserBatchStep): string[] {
  if (step.op === "navigate") return [`打开页面 ${step.url}`];
  if (step.op === "eval") return evalPreviewLines(String(step.expression || ""));
  if (step.op === "wait") return [`等待 ${step.ms ?? 0}ms`];
  return actionPreviewLines(step.actions || []);
}

function highlightTargetsFromSteps(
  steps: BrowserBatchStep[],
): Array<{ selector: string; label: string }> {
  const out: Array<{ selector: string; label: string }> = [];
  for (const step of steps) {
    if (step.op === "act") {
      out.push(...highlightTargetsFromActions(step.actions || []));
    } else if (step.op === "navigate") {
      out.push({ selector: "", label: `打开页面 ${step.url}` });
    } else if (step.op === "eval") {
      out.push(...highlightTargetsFromEval(String(step.expression || "")));
    } else if (step.op === "wait") {
      out.push({ selector: "", label: `等待 ${step.ms ?? 0}ms` });
    }
  }
  return out.slice(0, 24);
}

function classesForStep(step: BrowserBatchStep): BrowserActionClass[] {
  if (step.op === "navigate") return ["navigate"];
  if (step.op === "eval") return ["eval"];
  if (step.op === "act") return ["act"];
  return [];
}

export function createBrowserRunBatchTool(
  browserService: BrowserService | (() => BrowserService),
  factoryCtx?: ToolFactoryCtx,
): Tool {
  return {
    definition: {
      name: "browser_run_batch",
      description:
        "Run an ordered batch of Desktop browser mutations (navigate/act/eval/wait) after a single user approval. For form fills/clicks/checkboxes, use op=act with click/type selectors (not eval) so the user sees readable step labels like which option will be selected. Prefer this over many browser_act/browser_eval calls. Default tab is the visible 内置浏览器 when open, else a hidden agent tab. Max 20 steps. Does not type into password fields.",
      input_schema: {
        type: "object",
        properties: {
          tabId: {
            type: "string",
            description: "agent:<uuid> or user; omit for default (user if open, else agent)",
          },
          rationale: { type: "string", description: "Short why for the confirmation card" },
          steps: {
            type: "array",
            description: "Ordered steps",
            items: {
              type: "object",
              properties: {
                op: { type: "string", enum: ["navigate", "act", "eval", "wait"] },
                url: { type: "string" },
                waitUntil: { type: "string", enum: ["load", "domcontentloaded"] },
                expression: { type: "string" },
                ms: { type: "number" },
                actions: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      type: { type: "string", enum: ["click", "type", "press", "scroll", "wait"] },
                      ref: { type: "string", description: "Interactive element ref from browser_snapshot" },
                      selector: { type: "string" },
                      x: { type: "number" },
                      y: { type: "number" },
                      text: { type: "string" },
                      clear: { type: "boolean" },
                      key: { type: "string" },
                      ms: { type: "number" },
                      timeoutMs: { type: "number" },
                    },
                    required: ["type"],
                  },
                },
              },
              required: ["op"],
            },
          },
        },
        required: ["steps"],
      },
    },
    execute: async (params) => {
      const svc = resolveService(browserService);
      if (!svc.navigate || !svc.act || !svc.eval) return unavailable();

      const tabId = typeof params.tabId === "string" ? params.tabId : undefined;
      const rationale = typeof params.rationale === "string" ? params.rationale : undefined;
      const steps = Array.isArray(params.steps) ? (params.steps as BrowserBatchStep[]) : [];
      if (steps.length === 0) {
        return {
          success: false,
          data: { success: false, engine: "electron", error: "steps required" },
        };
      }
      if (steps.length > MAX_STEPS) {
        return {
          success: false,
          data: {
            success: false,
            engine: "electron",
            error: `batch exceeds max ${MAX_STEPS} steps; split the batch`,
          },
        };
      }

      const meta = await resolveTabOrigin(svc, tabId);
      const classes = actionClassList(steps.flatMap(classesForStep));
      const firstAct = steps.find((s) => s.op === "act") as
        | Extract<BrowserBatchStep, { op: "act" }>
        | undefined;
      const highlightTargets = highlightTargetsFromSteps(steps);
      const stepsPreview = steps.flatMap(stepPreviewLines);
      const firstSelector =
        (firstAct ? firstSelectorFromActions(firstAct.actions || []) : undefined) ||
        highlightTargets.find((t) => t.selector)?.selector;

      const gate = await gateBrowserWrite(factoryCtx, {
        origin: meta.origin,
        actionClasses: classes,
        stepsPreview,
        tabId: meta.tabId ?? tabId,
        url: meta.url,
        title: meta.title,
        firstSelector,
        highlightTargets,
        source: "browser_run_batch",
        rationale,
      });
      if (!gate.allowed) {
        return {
          success: false,
          data: {
            success: false,
            engine: "electron",
            code: "not_available",
            error: `Browser batch denied: ${gate.reason}`,
          },
        };
      }

      if (svc.highlight) {
        // Confirm-phase highlight already painted by chat SSE; clear only after deny path.
        // Before execute, flash all planned targets briefly.
        await svc
          .highlight({
            action: "flash",
            selector: firstSelector || "form, main, body",
            targets: highlightTargets,
            tabId: meta.tabId ?? tabId,
            ms: 500,
          })
          .catch(() => undefined);
      }

      const approvedOrigin = meta.origin;
      const results: unknown[] = [];
      let currentTabId = meta.tabId ?? tabId;

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        const before = await resolveTabOrigin(svc, currentTabId);
        if (before.origin !== "unknown" && approvedOrigin !== "unknown") {
          if (
            before.origin !== approvedOrigin &&
            step.op !== "navigate" &&
            classesForStep(step).length > 0
          ) {
            return {
              success: false,
              data: {
                success: false,
                engine: "electron",
                code: "act_failed",
                error: `origin_changed: was ${approvedOrigin}, now ${before.origin}; re-approve required`,
                results,
                stoppedAt: i,
              },
            };
          }
        }

        if (step.op === "wait") {
          const ms = Math.min(Math.max(0, Number(step.ms) || 0), 30_000);
          await new Promise((r) => setTimeout(r, ms));
          results.push({ op: "wait", ok: true, ms });
          continue;
        }

        if (step.op === "navigate") {
          const url = String(step.url || "").trim();
          if (!url) {
            return {
              success: false,
              data: {
                success: false,
                engine: "electron",
                error: "navigate step missing url",
                results,
                stoppedAt: i,
              },
            };
          }
          const navOrigin = originFromUrl(url);
          if (navOrigin !== approvedOrigin && approvedOrigin !== "unknown") {
            // Allow navigate as the approved step that changes origin, but stop after if more mutate steps need re-gate — design: stop before subsequent mutating after origin change
            const r = await svc.navigate!(url, currentTabId, step.waitUntil);
            results.push({ op: "navigate", ...r });
            if (!r.success) {
              return {
                success: false,
                data: { ...r, results, stoppedAt: i },
              };
            }
            currentTabId = r.tabId ?? currentTabId;
            // Remaining mutating steps after cross-origin navigate require new approval
            const rest = steps.slice(i + 1).filter((s) => classesForStep(s).length > 0);
            if (rest.length > 0) {
              return {
                success: false,
                data: {
                  success: false,
                  engine: "electron",
                  code: "act_failed",
                  error: `origin_changed after navigate to ${navOrigin}; remaining steps need a new batch approval`,
                  results,
                  stoppedAt: i + 1,
                },
              };
            }
            continue;
          }
          const r = await svc.navigate!(url, currentTabId, step.waitUntil);
          results.push({ op: "navigate", ...r });
          if (!r.success) {
            return {
              success: false,
              data: { ...r, results, stoppedAt: i },
            };
          }
          currentTabId = r.tabId ?? currentTabId;
          continue;
        }

        if (step.op === "eval") {
          const r = await svc.eval!(String(step.expression || ""), currentTabId);
          results.push({ op: "eval", ...r });
          if (!r.success) {
            return {
              success: false,
              data: { ...r, results, stoppedAt: i },
            };
          }
          continue;
        }

        if (step.op === "act") {
          const actions = Array.isArray(step.actions) ? step.actions : [];
          const stepTargets = highlightTargetsFromActions(actions);
          const sel = firstSelectorFromActions(actions);
          if (svc.highlight && (sel || stepTargets.length > 0)) {
            await svc
              .highlight({
                action: "flash",
                selector: sel || "form, main, body",
                targets: stepTargets,
                tabId: currentTabId,
              })
              .catch(() => undefined);
          }
          const r = await svc.act!(actions, currentTabId);
          results.push({ op: "act", ...r });
          if (!r.success) {
            return {
              success: false,
              data: { ...r, results, stoppedAt: i },
            };
          }
          currentTabId = r.tabId ?? currentTabId;
        }
      }

      if (svc.highlight) {
        await svc.highlight({ action: "clear", tabId: currentTabId }).catch(() => undefined);
      }

      return {
        success: true,
        data: {
          success: true,
          engine: "electron",
          tabId: currentTabId,
          results,
        },
      };
    },
  };
}

export function createBrowserRunBatchToolFactory(
  browserService: BrowserService | (() => BrowserService),
): (ctx: ToolFactoryCtx) => Tool {
  return (ctx) => createBrowserRunBatchTool(browserService, ctx);
}
