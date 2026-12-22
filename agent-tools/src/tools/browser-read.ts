import type { Tool } from "@zero/agent-types";
import type { ToolFactoryCtx } from "../provider.js";
import type { BrowserReadContext, BrowserService } from "../browser/types.js";

export interface CreateBrowserReadToolOptions {
  browserService: BrowserService;
  canBrowserLogin?: boolean;
  toolUseId?: string;
}

export function createBrowserReadTool(opts: CreateBrowserReadToolOptions): Tool {
  const { browserService, canBrowserLogin = true, toolUseId } = opts;

  return {
    definition: {
      name: "browser_read",
      description:
        "Read main text of a page. On Zero Desktop: omit url (or pass the current URL) to live-read the open tab without reloading — default tab is the visible 内置浏览器 when open, else a hidden agent tab. If url differs from the current page, returns navigate_required (use browser_run_batch with op=navigate first). On Web uses fetch fallback. Result codes: load_failed/empty_page = site unreachable or no readable text (NOT a login wall); login_requires_desktop / interactive login = true login wall; login_incomplete = user finished login UI but page still blocked.",
      input_schema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description:
              "Optional HTTP(S) URL. Omit on Desktop to live-read the current tab. If provided and canonicalize-equal to current URL, live-reads; if different, navigate_required.",
          },
          tabId: {
            type: "string",
            description: "Optional Desktop tab id (agent:<uuid> or user); omit for default (user if open, else agent)",
          },
        },
        required: [],
      },
    },
    execute: async (params) => {
      const urlRaw = typeof params.url === "string" ? params.url.trim() : "";
      const url = urlRaw || undefined;
      const tabId = typeof params.tabId === "string" ? params.tabId : undefined;
      const ctx: BrowserReadContext = {
        canBrowserLogin,
        toolUseId,
      };
      const result = await browserService.read(url, ctx, tabId);
      return { success: result.success, data: result };
    },
  };
}

/** Per-request factory: reads canBrowserLogin from ToolFactoryCtx at build time. */
export function createBrowserReadToolFactory(
  browserService: BrowserService,
): (ctx: ToolFactoryCtx) => Tool {
  return (ctx) =>
    createBrowserReadTool({
      browserService,
      canBrowserLogin: ctx.canBrowserLogin !== false,
      toolUseId: typeof ctx.toolUseId === "string" ? ctx.toolUseId : undefined,
    });
}
