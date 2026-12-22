/**
 * browser automation tool + fetch backend smoke (no Electron)
 * Run: npx tsx packages/agent-tools/src/browser/browser-automation.smoke.ts
 */
import { createFetchBrowserService } from "./fetch-backend.js";
import {
  createBrowserTabsTool,
  createBrowserEvalTool,
  createBrowserActTool,
  createBrowserNavigateTool,
  createBrowserScreenshotTool,
} from "../tools/browser-automation.js";
import { truncateJsonValue, type BrowserService } from "./types.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const svc = createFetchBrowserService();

  for (const [name, tool] of [
    ["tabs", createBrowserTabsTool(svc)],
    ["eval", createBrowserEvalTool(svc)],
    ["act", createBrowserActTool(svc)],
    ["nav", createBrowserNavigateTool(svc)],
    ["shot", createBrowserScreenshotTool(svc)],
  ] as const) {
    const result = await tool.execute(
      name === "tabs"
        ? { action: "list" }
        : name === "eval"
          ? { expression: "1+1" }
          : name === "act"
            ? { actions: [{ type: "click", selector: "button" }] }
            : name === "nav"
              ? { url: "https://example.com" }
              : {},
    );
    assert(result.success === false, `${name}: expected failure without bridge`);
    const data = result.data as { code?: string };
    assert(data.code === "bridge_unavailable", `${name}: code bridge_unavailable`);
  }

  const big = truncateJsonValue("x".repeat(300_000));
  assert(big.truncated === true, "truncate large eval");

  const mockSvc: BrowserService = {
    read: svc.read.bind(svc),
    async eval(expression: string) {
      return {
        success: true,
        engine: "electron",
        tabId: "agent:test",
        value: expression === "1+1" ? 2 : null,
      };
    },
    async act() {
      return {
        success: false,
        engine: "electron",
        code: "tab_unavailable",
        error: "user tab unavailable (open 内置浏览器 first)",
      };
    },
  };

  const evalTool = createBrowserEvalTool(mockSvc);
  const ok = await evalTool.execute({ expression: "1+1" });
  assert(ok.success === true, "eval mock success");
  assert((ok.data as { value: number }).value === 2, "eval value 2");

  const actTool = createBrowserActTool(mockSvc);
  const userMissing = await actTool.execute({
    actions: [{ type: "click", selector: "a" }],
    tabId: "user",
  });
  assert(userMissing.success === false, "user tab act fails when unavailable");
  assert(
    (userMissing.data as { code?: string }).code === "tab_unavailable",
    "user tab unavailable code",
  );

  console.log("browser-automation smoke: all passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
