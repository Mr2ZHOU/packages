import type {
  MediaProvider,
  MediaService,
  MediaJob,
  MediaJobInput,
  MediaJobType,
  OcrResult,
  OcrTextLine,
  OcrAnnotation,
} from "./index.js";

// ── 契约形状位：OcrResult 类型可赋值 ──
const line: OcrTextLine = { text: "HELLO", conf: 0.99, bbox: [1, 2, 3, 4] };
const ann: OcrAnnotation = {
  color: "red",
  annotatedText: [{ text: "HELLO", bbox: [1, 2, 3, 4], score: 1, reasons: ["被包围(边数=4)"] }],
  regions: [{ bbox: [0, 0, 10, 10], enclosedText: ["HELLO"], hasText: true }],
};
const ocr: OcrResult = {
  imageRef: "/tmp/x.png",
  fullText: "HELLO",
  textLines: [line],
  annotations: [ann],
  note: "部分标注区域内无文字",
};
void ocr;

// ── mock provider：实现 MediaProvider SPI ──
const jobs = new Map<string, MediaJob>();
let seq = 0;
const provider: MediaProvider = {
  id: "mock-ocr",
  jobTypes: ["ocr"],
  submit: async (input: MediaJobInput) => {
    const job: MediaJob = {
      jobId: `j-${++seq}`,
      input,
      status: "completed",
      progress: 1,
      outputs: [],
      result: { imageRef: input.params.path, fullText: "", textLines: [] },
    };
    jobs.set(job.jobId, job);
    return job;
  },
  get: async (id) => jobs.get(id) ?? null,
  cancel: async () => false,
  capabilities: async () => ["ocr"],
};

// ── mock service：实现 MediaService（注册表 + 路由语义）──
const byType = new Map<MediaJobType, MediaProvider>();
const service: MediaService = {
  register: async (p) => {
    for (const t of p.jobTypes) byType.set(t, p);
  },
  submit: async (input) => {
    const p = byType.get(input.type);
    if (!p) throw new Error(`no provider for job type: ${input.type}`);
    return p.submit(input);
  },
  get: async (id) => jobs.get(id) ?? null,
  cancel: async (id) => {
    const j = jobs.get(id);
    return j != null;
  },
  capabilities: async () => [...byType.keys()],
};
void service;

// ── 行为断言 ──
await service.register(provider);
const job = await service.submit({ type: "ocr", params: { path: "/tmp/a.png" } });
if (job.status !== "completed") throw new Error("mock job should complete");
if (job.outputs.length !== 0) throw new Error("ocr job outputs should be empty");
if ((job.result as OcrResult).imageRef !== "/tmp/a.png") throw new Error("result imageRef mismatch");

let failed = false;
try {
  await service.submit({ type: "tts", params: {} });
} catch {
  failed = true;
}
if (!failed) throw new Error("submit without provider must fail-fast");

const caps = await service.capabilities();
if (caps.length !== 1 || caps[0] !== "ocr") throw new Error(`capabilities mismatch: ${caps}`);

const back = await service.get(job.jobId);
if (back?.jobId !== job.jobId) throw new Error("get roundtrip failed");

console.log("ℹ smoke pass: media contracts (SPI + routing + OcrResult + fail-fast)");
