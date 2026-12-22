/**
 * MediaService 实现 — provider 注册表 + 任务门面（agent-media-impl 决策 1）。
 *
 * - MediaServiceRegistry：register（幂等覆盖，同 jobType 后注册优先）+ 按
 *   input.type ∈ provider.jobTypes 路由 + 无 provider fail-fast + 生命周期透传。
 * - PaddleOcrProvider：经 McpStdioClient 接入 annotation-ocr（决策 3）：
 *   懒启动 + 常驻 + 串行队列（libpaddle 线程亲和性）+ capabilities 诚实降级。
 */

import type {
  MediaJob,
  MediaJobInput,
  MediaJobStatus,
  MediaJobType,
  MediaProvider,
  MediaService,
  OcrAnnotation,
  OcrResult,
  OcrTextLine,
} from "./index.js";
import { McpStdioClient, extractToolPayload, type ExternalToolInfo } from "@zero/agent-mcp";

// ─────────────────────────────────────────────────────────────
// MediaServiceRegistry
// ─────────────────────────────────────────────────────────────

export class MediaServiceRegistry implements MediaService {
  /** jobType → provider（同类型后注册覆盖） */
  private readonly byType = new Map<MediaJobType, MediaProvider>();
  /** 全部已注册 provider（capabilities 并集与去重用） */
  private readonly providers = new Map<string, MediaProvider>();

  async register(provider: MediaProvider): Promise<void> {
    this.providers.set(provider.id, provider);
    for (const t of provider.jobTypes) this.byType.set(t, provider);
  }

  async submit(input: MediaJobInput): Promise<MediaJob> {
    const provider = this.byType.get(input.type);
    if (!provider) {
      throw new Error(`no media provider registered for job type: ${input.type}`);
    }
    return provider.submit(input);
  }

  async get(jobId: string): Promise<MediaJob | null> {
    for (const p of this.providers.values()) {
      const job = await p.get(jobId);
      if (job) return job;
    }
    return null;
  }

  async cancel(jobId: string): Promise<boolean> {
    for (const p of this.providers.values()) {
      if (await p.cancel(jobId)) return true;
    }
    return false;
  }

  async capabilities(): Promise<MediaJobType[]> {
    const all = new Set<MediaJobType>();
    for (const p of this.providers.values()) {
      for (const c of await p.capabilities()) all.add(c);
    }
    return [...all];
  }
}

// ─────────────────────────────────────────────────────────────
// PaddleOcrProvider
// ─────────────────────────────────────────────────────────────

export interface PaddleOcrProviderOptions {
  /** MCP server 启动命令（如 "bash"） */
  command: string;
  /** 启动参数（缺省 []；annotation-ocr 用 ["/path/run-mcp.sh"]） */
  args?: string[];
  /** 工作目录（annotation-ocr 仓库根） */
  cwd?: string;
  /** initialize 握手超时 ms（缺省 180000——覆盖模型已缓存的重启场景） */
  startupTimeoutMs?: number;
  /** 单请求超时 ms（缺省 60000——spike 实测热调用 0.4s，100 倍余量） */
  requestTimeoutMs?: number;
  /** 额外环境变量（如代理注入；不影响调用方环境） */
  env?: Record<string, string>;
}

interface QueueEntry {
  job: MediaJob;
  run: () => Promise<void>;
}

/** OCR 参数（MediaJobInput.params 约定字段） */
interface OcrParams {
  path?: unknown;
  colors?: unknown;
  lang?: unknown;
  cropDir?: unknown;
}

export class PaddleOcrProvider implements MediaProvider {
  readonly id = "paddle-ocr";
  readonly jobTypes = ["ocr"] as const;

  private client: McpStdioClient | null = null;
  private startPromise: Promise<void> | null = null;
  private readonly jobs = new Map<string, MediaJob>();
  private readonly queue: QueueEntry[] = [];
  private draining = false;
  private seq = 0;

  private readonly options: Required<Pick<PaddleOcrProviderOptions, "args" | "startupTimeoutMs" | "requestTimeoutMs">> &
    PaddleOcrProviderOptions;

  constructor(options: PaddleOcrProviderOptions) {
    this.options = { args: [], startupTimeoutMs: 180_000, requestTimeoutMs: 60_000, ...options };
  }

  async capabilities(): Promise<MediaJobType[]> {
    // 诚实降级：外部环境缺失（spawn 失败/握手超时）→ 返回 []，不抛异常
    try {
      await this.ensureStarted();
      return ["ocr"];
    } catch {
      return [];
    }
  }

  /** 懒启动（幂等）：首次 submit/capabilities 才 spawn；失败清理后可重试 */
  private ensureStarted(): Promise<void> {
    if (this.client?.running) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      const client = new McpStdioClient({
        command: this.options.command,
        args: this.options.args,
        cwd: this.options.cwd,
        startupTimeoutMs: this.options.startupTimeoutMs,
        requestTimeoutMs: this.options.requestTimeoutMs,
        env: this.options.env,
      });
      try {
        await client.start();
        this.client = client;
      } catch (err) {
        client.close();
        throw err;
      } finally {
        this.startPromise = null;
      }
    })();
    return this.startPromise;
  }

  async submit(input: MediaJobInput): Promise<MediaJob> {
    const params = (input.params ?? {}) as OcrParams;
    if (typeof params.path !== "string" || !params.path) {
      const job: MediaJob = {
        jobId: this.nextJobId(),
        input,
        status: "failed",
        progress: 0,
        outputs: [],
        error: "missing required param: path",
      };
      this.jobs.set(job.jobId, job);
      return job;
    }

    const job: MediaJob = {
      jobId: this.nextJobId(),
      input,
      status: "queued",
      progress: 0,
      outputs: [],
    };
    this.jobs.set(job.jobId, job);

    // 串行队列：libpaddle 非线程安全 + 线程亲和性，并发 = 劣化（design 决策 3）
    this.queue.push({ job, run: () => this.execute(job) });
    void this.drain();
    return job;
  }

  async get(jobId: string): Promise<MediaJob | null> {
    return this.jobs.get(jobId) ?? null;
  }

  async cancel(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.status === "queued") {
      const idx = this.queue.findIndex((e) => e.job.jobId === jobId);
      if (idx >= 0) this.queue.splice(idx, 1);
      this.jobs.set(jobId, { ...job, status: "cancelled" });
      return true;
    }
    // 在途任务不抢占（等 server 返回）；非 queued/running 状态不可取消
    return false;
  }

  /** 显式关闭外部 MCP server 进程 */
  close(): void {
    this.client?.close();
    this.client = null;
  }

  private nextJobId(): string {
    return `ocr-${++this.seq}-${Date.now().toString(36)}`;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const entry = this.queue.shift()!;
        const current = this.jobs.get(entry.job.jobId);
        if (current?.status === "cancelled") continue; // 已取消，跳过
        await entry.run();
      }
    } finally {
      this.draining = false;
    }
  }

  private async execute(job: MediaJob): Promise<void> {
    const params = job.input.params as OcrParams;
    try {
      await this.ensureStarted();
      this.jobs.set(job.jobId, { ...job, status: "running", progress: 0.1 });
      const client = this.client!;
      const useAnnotation = Array.isArray(params.colors) && params.colors.length > 0;

      const args: Record<string, unknown> = { image_path: params.path };
      if (typeof params.lang === "string") args.lang = params.lang;
      if (useAnnotation) {
        args.colors = params.colors;
        if (typeof params.cropDir === "string") args.crop_dir = params.cropDir;
      }

      const raw = await client.callTool(useAnnotation ? "annotation_ocr" : "ocr", args, this.options.requestTimeoutMs);
      const payload = extractToolPayload(raw);
      if (payload.error) {
        throw new Error(String(payload.error));
      }
      const result = useAnnotation ? this.mapAnnotation(payload, params) : this.mapOcr(payload, params);
      this.jobs.set(job.jobId, { ...job, status: "completed", progress: 1, result });
    } catch (err) {
      this.jobs.set(job.jobId, {
        ...job,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ocr 响应 → OcrResult（bbox 数组保形） */
  private mapOcr(payload: Record<string, unknown>, params: OcrParams): OcrResult {
    const textLines: OcrTextLine[] = (Array.isArray(payload.text_lines) ? payload.text_lines : []).map(
      (it: Record<string, unknown>) => ({
        text: String(it.text ?? ""),
        conf: Number(it.conf ?? 0),
        bbox: this.toBbox(it.bbox),
      }),
    );
    return {
      imageRef: String(params.path ?? ""),
      fullText: String(payload.full_text ?? textLines.map((l) => l.text).join("\n")),
      textLines,
    };
  }

  /** annotation_ocr 响应 → OcrResult（annotations 按 color 展开） */
  private mapAnnotation(payload: Record<string, unknown>, params: OcrParams): OcrResult {
    const base = this.mapOcr(payload, params);
    const byColor = (payload.by_color ?? {}) as Record<string, Record<string, unknown>>;
    const annotations: OcrAnnotation[] = Object.entries(byColor).map(([color, v]) => ({
      color,
      annotatedText: (Array.isArray(v.annotated_text) ? v.annotated_text : []).map(
        (it: Record<string, unknown>) => ({
          text: String(it.text ?? ""),
          bbox: this.toBbox(it.bbox),
          score: Number(it.score ?? 0),
          reasons: Array.isArray(it.reasons) ? it.reasons.map(String) : [],
        }),
      ),
      regions: (Array.isArray(v.regions) ? v.regions : []).map((r: Record<string, unknown>) => ({
        bbox: this.toBbox(r.bbox),
        enclosedText: Array.isArray(r.enclosed_text) ? r.enclosed_text.map(String) : [],
        hasText: r.has_text === true,
        ...(typeof r.crop === "string" ? { cropPath: r.crop } : {}),
      })),
    }));
    return {
      ...base,
      ...(annotations.length > 0 ? { annotations } : {}),
      ...(typeof payload.note === "string" && payload.note ? { note: payload.note } : {}),
    };
  }

  private toBbox(v: unknown): [number, number, number, number] {
    const arr = Array.isArray(v) ? v : [];
    return [Number(arr[0] ?? 0), Number(arr[1] ?? 0), Number(arr[2] ?? 0), Number(arr[3] ?? 0)];
  }
}

// 状态字面量类型守卫（防 MediaJobStatus 拼写漂移）
export const MEDIA_JOB_STATUSES: readonly MediaJobStatus[] = ["queued", "running", "completed", "failed", "cancelled"];
