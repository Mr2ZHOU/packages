/**
 * Media / AIGC contracts — 多模态媒体公共契约。
 *
 * 覆盖：图片理解、OCR、转写、TTS、图片/视频生成、媒体任务生命周期。
 *
 * 契约修订（agent-media-impl）：
 * - MediaProvider SPI：具体后端（本地 OCR / 云视觉 / ComfyUI）实现此接口，
 *   MediaService 语义 = provider 注册表 + 任务门面（register + 按 jobType 路由）。
 * - MediaJob.result：理解/OCR 类任务的结构化产出，与 outputs（生成类 blob 产物）正交。
 *   result 判别映射表：input.type === "ocr" → OcrResult；
 *   input.type === "image-understand" → ImageUnderstanding（agent-types/visual-context.ts）。
 * - OcrResult：OCR 任务结构化产出 schema，形状对齐 annotation-ocr 实测输出
 *   （spike 2026-09-06：textLines[{text,conf,bbox}] / annotations / note 透传）。
 */

export type MediaKind = "image" | "audio" | "video" | "document";

export interface MediaAsset {
  readonly assetId: string;
  readonly kind: MediaKind;
  readonly mimeType: string;
  /** blob 存储引用 */
  readonly ref: string;
  readonly bytes: number;
  readonly createdAt: string;
  /** 来源与版权记录 */
  readonly provenance?: { generator?: string; prompt?: string; license?: string };
}

export type MediaJobType =
  | "image-understand"
  | "ocr"
  | "audio-transcribe"
  | "tts"
  | "image-generate"
  | "image-edit"
  | "video-generate";

export type MediaJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface MediaJobInput {
  readonly type: MediaJobType;
  /** 输入资产 id（生成类可空） */
  readonly inputAssetIds?: string[];
  /**
   * 任务参数（由 provider 定义）。OCR 任务约定字段：
   * - `path: string`（必填）本地图片路径
   * - `colors?: string[]`（存在即触发标注检测；枚举 red/green/blue/yellow/orange/purple）
   * - `lang?: string`（缺省 "ch"）
   * - `cropDir?: string`（给定则标注区域裁剪 PNG 落盘，regions[].cropPath 返回路径）
   */
  readonly params: Record<string, unknown>;
}

export interface MediaJob {
  readonly jobId: string;
  readonly input: MediaJobInput;
  readonly status: MediaJobStatus;
  readonly progress: number;
  /** 生成类任务的 blob 产物（含 provenance 版权溯源） */
  readonly outputs: MediaAsset[];
  /** 理解/OCR 类任务的结构化产出（ocr → OcrResult；与 outputs 正交） */
  readonly result?: unknown;
  readonly error?: string;
}

/** OCR 单行识别结果（bbox = [x1, y1, x2, y2] 像素坐标） */
export interface OcrTextLine {
  readonly text: string;
  /** 置信度 0–1 */
  readonly conf: number;
  readonly bbox: [number, number, number, number];
}

/** 某颜色的标注检测结果 */
export interface OcrAnnotation {
  readonly color: string;
  /** 命中标注的文字（score 0–1，reasons 为上游判定依据描述） */
  readonly annotatedText: Array<{
    readonly text: string;
    readonly bbox: [number, number, number, number];
    readonly score: number;
    readonly reasons: string[];
  }>;
  /** 标注区域（圈/框整体）；enclosedText 为区域内完整命中的文字行 */
  readonly regions: Array<{
    readonly bbox: [number, number, number, number];
    readonly enclosedText: string[];
    readonly hasText: boolean;
    /** params.cropDir 给定时裁剪 PNG 的落盘路径 */
    readonly cropPath?: string;
  }>;
}

/**
 * OcrResult — ocr 任务的结构化产出（MediaJob.result）。
 * 形状对齐 annotation-ocr 实测输出；note 为上游提示透传
 * （如「部分标注区域内无文字，需交给视觉模型识别」）。
 * 上游输出为原样透传（含全大写归一化行为），本契约不做大小写承诺。
 */
export interface OcrResult {
  readonly imageRef: string;
  readonly fullText: string;
  readonly textLines: OcrTextLine[];
  /** 仅 params.colors 非空（标注检测路径）时存在 */
  readonly annotations?: OcrAnnotation[];
  readonly note?: string;
}

/**
 * MediaProvider — 具体媒体后端的 SPI。
 * 实现必须支持：capabilities 诚实降级（外部依赖缺失返回 []，不抛异常）、
 * 任务生命周期回报（queued/running/completed/failed/cancelled）。
 */
export interface MediaProvider {
  /** provider 标识（如 "paddle-ocr"）；同 jobType 重复注册时后注册覆盖 */
  readonly id: string;
  /** 声明支持的任务类型（submit 路由依据） */
  readonly jobTypes: readonly MediaJobType[];
  submit(input: MediaJobInput): Promise<MediaJob>;
  get(jobId: string): Promise<MediaJob | null>;
  cancel(jobId: string): Promise<boolean>;
  /** 当前可用任务类型（外部依赖缺失时返回 []） */
  capabilities(): Promise<MediaJobType[]>;
}

/**
 * MediaService — 媒体任务统一入口（provider 注册表 + 门面）。
 * 实现必须支持：register（幂等覆盖）、按 input.type ∈ provider.jobTypes 路由、
 * 无 provider 接住时 fail-fast 报错、进度、取消、产物元数据、能力发现。
 */
export interface MediaService {
  /** 注册 provider；同 jobType 已有注册时覆盖（后注册优先） */
  register(provider: MediaProvider): Promise<void>;
  submit(input: MediaJobInput): Promise<MediaJob>;
  get(jobId: string): Promise<MediaJob | null>;
  cancel(jobId: string): Promise<boolean>;
  /** 全部已注册 provider 支持的任务类型并集 */
  capabilities(): Promise<MediaJobType[]>;
}
