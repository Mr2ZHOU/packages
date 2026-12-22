import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createBrowserActTool,
  createBrowserDiagnosticsTool,
  createBrowserSnapshotTool,
  type BrowserService,
} from "../index.js";
import { actionPreviewLines, highlightTargetsFromActions } from "../tools/browser-permission.js";

test("browser_snapshot and browser_diagnostics forward calls and clamp options", async () => {
  let receivedOpts: { clear?: boolean; limit?: number } | undefined;
  const mockSvc: BrowserService = {
    read: async (url) => ({ success: true, url: url ?? "", engine: "electron" }),
    snapshot: async (tabId) => ({
      success: true,
      engine: "electron",
      tabId: tabId ?? "t1",
      url: "http://localhost:8080/",
      title: "Provider Console",
      snapshotId: "snap-1",
      source: "cdp",
      elements: [{ ref: "e1", role: "button", tag: "button", name: "登录" }],
    }),
    diagnostics: async (tabId, opts) => {
      receivedOpts = opts;
      return {
        success: true,
        engine: "electron",
        tabId: tabId ?? "t1",
        cdpAttached: true,
        consoleErrors: [{ level: "error", text: "TypeError: boom", timestamp: 1 }],
        networkErrors: [{ url: "http://localhost:8080/api/items", method: "POST", status: 500, timestamp: 2 }],
      };
    },
    act: async (actions, tabId) => ({
      success: true,
      engine: "electron",
      tabId: tabId ?? "t1",
      value: { count: actions.length, firstRef: actions[0] && "ref" in actions[0] ? actions[0].ref : undefined },
    }),
  };

  const snapTool = createBrowserSnapshotTool(mockSvc);
  const snapRes = await snapTool.execute({ tabId: "tab-a" });
  assert.equal(snapRes.success, true);
  assert.equal((snapRes.data as { elements?: Array<{ ref: string }> }).elements?.[0]?.ref, "e1");

  const diagTool = createBrowserDiagnosticsTool(mockSvc);
  const diagRes = await diagTool.execute({ tabId: "tab-a", clear: true, limit: 999 });
  assert.equal(diagRes.success, true);
  assert.deepEqual(receivedOpts, { clear: true, limit: 100 });
  assert.equal((diagRes.data as { networkErrors?: Array<{ status?: number }> }).networkErrors?.[0]?.status, 500);

  const actTool = createBrowserActTool(mockSvc);
  const actRes = await actTool.execute({ tabId: "tab-a", actions: [{ type: "click", ref: "e1" }] });
  assert.equal(actRes.success, true);
  assert.equal((actRes.data as { value?: { firstRef?: string } }).value?.firstRef, "e1");

  const labels = actionPreviewLines([
    { type: "type", ref: "e2", text: "admin" },
    { type: "click", ref: "e1" },
  ]);
  assert.deepEqual(labels, ["填写「admin」→ [e2]", "点击元素 [e1]"]);
  assert.equal(highlightTargetsFromActions([{ type: "click", ref: "e1" }]).length, 1);
});
