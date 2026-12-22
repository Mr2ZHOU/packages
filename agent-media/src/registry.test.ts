// MediaServiceRegistry + PaddleOcrProvider 单元测试 — mock MCP server，不依赖真实 Python 环境。
// 运行：node dist/registry.test.js（需先 cp mock server 到 dist，见 package.json test 流程）
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MediaServiceRegistry, PaddleOcrProvider } from "./registry.js";
import type { MediaJob, MediaProvider } from "./index.js";

const MOCK = join(dirname(fileURLToPath(import.meta.url)), "mock-mcp-server.mjs");
let passed = 0;
function ok(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  passed++;
  console.log(`  ✓ ${msg}`);
}

// ── 4.3 Registry：路由 / fail-fast / 覆盖 / 生命周期 ──
{
  const registry = new MediaServiceRegistry();
  const calls: string[] = [];
  const p1: MediaProvider = {
    id: "p1",
    jobTypes: ["ocr"],
    submit: async (i) => {
      calls.push("p1");
      return { jobId: "p1-j", input: i, status: "completed", progress: 1, outputs: [] };
    },
    get: async () => null,
    cancel: async () => false,
    capabilities: async () => ["ocr"],
  };
  const p2: MediaProvider = {
    id: "p2",
    jobTypes: ["ocr"],
    submit: async (i) => {
      calls.push("p2");
      return { jobId: "p2-j", input: i, status: "completed", progress: 1, outputs: [] };
    },
    get: async () => null,
    cancel: async () => false,
    capabilities: async () => ["ocr"],
  };

  await registry.register(p1);
  await registry.register(p2); // 同 jobType 后注册覆盖
  const job = await registry.submit({ type: "ocr", params: { path: "/x.png" } });
  ok(job.jobId === "p2-j", "later registration overrides same jobType");
  ok(calls.length === 1 && calls[0] === "p2", "submit routed to overriding provider");

  let failed = false;
  try {
    await registry.submit({ type: "tts", params: {} });
  } catch (e) {
    failed = String(e).includes("no media provider");
  }
  ok(failed, "submit without provider fails fast");

  const caps = await registry.capabilities();
  ok(caps.length === 1 && caps[0] === "ocr", "capabilities is union of providers");

  ok((await registry.cancel("missing")) === false, "cancel unknown jobId returns false");
  ok((await registry.get("missing")) === null, "get unknown jobId returns null");
}

// ── 5.6 Provider：懒启动 / 降级 / 串行 / 取消 / 参数校验 / 结果映射 ──
{
  // 5.6a spawn 失败 → capabilities 诚实降级
  const dead = new PaddleOcrProvider({ command: "/nonexistent-binary-xyz", startupTimeoutMs: 3000 });
  ok((await dead.capabilities()).length === 0, "capabilities degrades to [] when spawn fails");
  const dj = await dead.submit({ type: "ocr", params: { path: "/x.png" } });
  const djDone = await waitFor(dead, dj.jobId, "failed", 10_000);
  ok(typeof djDone.error === "string" && djDone.error.length > 0, "submit fails gracefully when backend unavailable");

  // 5.6b 缺 path → 任务即 failed（不 spawn）
  const provider = new PaddleOcrProvider({ command: process.execPath, args: [MOCK], requestTimeoutMs: 8000 });
  const noPath = await provider.submit({ type: "ocr", params: {} });
  ok(noPath.status === "failed" && noPath.error?.includes("path"), "missing path fails immediately");

  // 5.6c 正常 OCR：懒启动 + 结果映射保形
  const j1 = await provider.submit({ type: "ocr", params: { path: "/tmp/a.png" } });
  ok(j1.status === "queued" || j1.status === "running", "submit returns queued/running job");
  const j1done = await waitFor(provider, j1.jobId, "completed");
  const r1 = j1done.result as Record<string, unknown>;
  ok(r1.imageRef === "/tmp/a.png", "result.imageRef preserved");
  ok(r1.fullText === "MOCK TEXT", "result.fullText mapped");
  const lines = r1.textLines as Array<Record<string, unknown>>;
  ok(lines.length === 1 && lines[0].conf === 0.98 && JSON.stringify(lines[0].bbox) === "[1,2,3,4]", "textLines bbox shape preserved");
  ok(r1.annotations === undefined, "plain ocr has no annotations");

  // 5.6d colors 触发标注检测路径（mock 不区分，验证调用不炸 + note 透传位）
  const j2 = await provider.submit({ type: "ocr", params: { path: "/tmp/b.png", colors: ["red"] } });
  const j2done = await waitFor(provider, j2.jobId, "completed");
  ok(j2done.status === "completed", "annotation path completes");

  // 5.6e 串行顺序：并发 submit 按序完成
  const ids: string[] = [];
  const submits = await Promise.all([
    provider.submit({ type: "ocr", params: { path: "/tmp/c1.png" } }),
    provider.submit({ type: "ocr", params: { path: "/tmp/c2.png" } }),
    provider.submit({ type: "ocr", params: { path: "/tmp/c3.png" } }),
  ]);
  for (const s of submits) {
    await waitFor(provider, s.jobId, "completed");
    ids.push(s.jobId);
  }
  ok(ids.length === 3, "serial queue drains all three");

  // 5.6f 取消排队任务（构造慢 server 场景：slow 模式 3s/请求）
  const slow = new PaddleOcrProvider({ command: process.execPath, args: [MOCK, "slow"], requestTimeoutMs: 15000 });
  const s1 = await slow.submit({ type: "ocr", params: { path: "/tmp/s1.png" } });
  // 等 s1 真正进入 running（懒启动握手完成）后再提交 s2，保证 s2 排队
  await waitFor(slow, s1.jobId, "running", 20_000);
  const s2 = await slow.submit({ type: "ocr", params: { path: "/tmp/s2.png" } });
  ok((await slow.cancel(s2.jobId)) === true, "cancel queued task returns true");
  const s2after = await slow.get(s2.jobId);
  ok(s2after?.status === "cancelled", "queued task becomes cancelled");
  ok((await slow.cancel(s1.jobId)) === false, "cancel in-flight task returns false");
  await waitFor(slow, s1.jobId, "completed");
  slow.close();

  // 5.6g capabilities 正常路径
  const caps = await provider.capabilities();
  ok(caps.length === 1 && caps[0] === "ocr", "capabilities returns [ocr] when backend healthy");
  provider.close();
}

// ── 6.2 真实 annotation-ocr 冒烟（环境可选：无 venv 时 skip）──
const REAL_ROOT = "/tmp/agent-annotation-ocr";
const realVenv = join(REAL_ROOT, ".venv/bin/python");
if (spawnSync("test", ["-x", realVenv]).status === 0) {
  console.log("  ── 真实冒烟（annotation-ocr 已部署）──");
  const real = new PaddleOcrProvider({ command: "bash", args: [join(REAL_ROOT, "run-mcp.sh")], cwd: REAL_ROOT, startupTimeoutMs: 180_000 });
  const caps = await real.capabilities();
  ok(caps.length === 1 && caps[0] === "ocr", "real backend capabilities [ocr]");

  const plain = await real.submit({ type: "ocr", params: { path: "/tmp/media-spike/test-plain.png" } });
  const plainDone = await waitFor(real, plain.jobId, "completed", 120_000);
  const pr = plainDone.result as Record<string, unknown>;
  const fullText = String(pr.fullText ?? "");
  ok(fullText.includes("OKR") && fullText.includes("REVENUE"), "real OCR recognizes plain text image");

  const annot = await real.submit({ type: "ocr", params: { path: "/tmp/media-spike/test-annotated.png", colors: ["red"] } });
  const annotDone = await waitFor(real, annot.jobId, "completed", 120_000);
  const ar = annotDone.result as Record<string, unknown>;
  const annotations = ar.annotations as Array<Record<string, unknown>>;
  ok(Array.isArray(annotations) && annotations[0].color === "red", "real annotation detection returns red entry");
  const annotatedText = annotations[0].annotatedText as Array<Record<string, unknown>>;
  ok(annotatedText.some((t) => String(t.text).includes("850MS")), "red box text hit (spike ④ 复验)");
  real.close();
} else {
  console.log("  ℹ skip 真实冒烟（annotation-ocr venv 未部署，环境可选）");
}

console.log(`ℹ pass ${passed}/${passed} registry+provider tests`);

// ── helper：轮询等待任务到达目标状态 ──
async function waitFor(p: PaddleOcrProvider, jobId: string, status: string, timeoutMs = 30_000): Promise<MediaJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await p.get(jobId);
    if (!job) throw new Error(`job not found: ${jobId}`);
    if (job.status === status) return job;
    if (job.status === "failed") throw new Error(`job failed: ${job.error}`);
    if (Date.now() > deadline) throw new Error(`timeout waiting ${jobId} → ${status} (got ${job.status})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
