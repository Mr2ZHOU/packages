// mediaJobToTool 单测（platform-integration-gaps tasks 4.3）—
// mock provider 下 OCR 工具往返 / 失败透传 / 超时返回 jobId。
// 运行：node dist/tool-adapter.test.js（构建后）
import { strict as assert } from "node:assert";
import { mediaJobToTool } from "./tool-adapter.js";
import { MediaServiceRegistry } from "./registry.js";
import type { MediaJob, MediaJobInput, MediaProvider } from "./index.js";

let passed = 0;
function ok(cond: unknown, msg: string): void {
  assert.ok(cond, msg);
  passed++;
  console.log(`  ✓ ${msg}`);
}

/** 可编程 mock provider：脚本控制任务状态推进 */
function makeMockProvider(script: {
  result?: unknown;
  failWith?: string;
  hangMs?: number;
}): MediaProvider {
  const jobs = new Map<string, MediaJob>();
  let seq = 0;
  return {
    id: "mock",
    jobTypes: ["ocr"],
    submit: async (input: MediaJobInput) => {
      const job: MediaJob & { _script?: unknown } = {
        jobId: `j-${++seq}`,
        input,
        status: script.failWith ? "failed" : script.hangMs ? "running" : "completed",
        progress: script.failWith || script.hangMs ? 0.1 : 1,
        outputs: [],
        ...(script.result !== undefined ? { result: script.result } : {}),
        ...(script.failWith ? { error: script.failWith } : {}),
      };
      jobs.set(job.jobId, job);
      if (script.hangMs) {
        // hangMs 后完成（用于超时测试：hangMs > timeoutMs）
        setTimeout(() => {
          jobs.set(job.jobId, { ...job, status: "completed", progress: 1, result: script.result });
        }, script.hangMs);
      }
      return job;
    },
    get: async (id) => jobs.get(id) ?? null,
    cancel: async () => false,
    capabilities: async () => ["ocr"],
  };
}

// ── 1. OCR 工具往返：result 透传 ──
{
  const registry = new MediaServiceRegistry();
  await registry.register(makeMockProvider({ result: { imageRef: "/tmp/a.png", fullText: "HELLO", textLines: [] } }));
  const tool = mediaJobToTool(registry, "ocr");
  ok(tool.definition.name === "media_ocr", "tool name = media_ocr");
  ok(tool.definition.input_schema.required.includes("path"), "default OCR schema requires path");
  const r = await tool.execute({ path: "/tmp/a.png" });
  ok(r.success === true, "ocr tool succeeds");
  ok((r.data as Record<string, unknown>).fullText === "HELLO", "result passthrough");
}

// ── 2. 失败透传 ──
{
  const registry = new MediaServiceRegistry();
  await registry.register(makeMockProvider({ failWith: "missing required param: path" }));
  const tool = mediaJobToTool(registry, "ocr");
  const r = await tool.execute({ path: "/tmp/a.png" });
  ok(r.success === false && String(r.error).includes("path"), "failed job → success:false + error");
}

// ── 3. 超时返回 jobId ──
{
  const registry = new MediaServiceRegistry();
  await registry.register(makeMockProvider({ hangMs: 5_000, result: { late: true } }));
  const tool = mediaJobToTool(registry, "ocr", { timeoutMs: 200, pollIntervalMs: 20 });
  const r = await tool.execute({ path: "/tmp/a.png" });
  ok(r.success === false && String(r.error).includes("jobId:"), "timeout → error contains jobId");
}

// ── 4. 无 provider fail-fast 透传 ──
{
  const registry = new MediaServiceRegistry();
  const tool = mediaJobToTool(registry, "tts");
  const r = await tool.execute({});
  ok(r.success === false && String(r.error).includes("no media provider"), "submit fail-fast surfaces as tool error");
}

// ── 5. 生成类任务（无 result）返回 outputs 元数据 ──
{
  const jobs = new Map<string, MediaJob>();
  const genProvider: MediaProvider = {
    id: "mock-gen",
    jobTypes: ["image-generate"],
    submit: async (input) => {
      const job: MediaJob = {
        jobId: "g-1",
        input,
        status: "completed",
        progress: 1,
        outputs: [{ assetId: "a1", kind: "image", mimeType: "image/png", ref: "blob://x", bytes: 10, createdAt: new Date().toISOString() }],
      };
      jobs.set(job.jobId, job);
      return job;
    },
    get: async (id) => jobs.get(id) ?? null,
    cancel: async () => false,
    capabilities: async () => ["image-generate"],
  };
  const registry = new MediaServiceRegistry();
  await registry.register(genProvider);
  const tool = mediaJobToTool(registry, "image-generate");
  const r = await tool.execute({});
  ok(r.success === true && Array.isArray(r.data) && (r.data as Array<Record<string, unknown>>)[0].ref === "blob://x", "no result → outputs metadata returned");
}

console.log(`ℹ pass ${passed}/${passed} tool-adapter tests`);
