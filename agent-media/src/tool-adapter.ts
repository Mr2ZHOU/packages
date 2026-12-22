/**
 * media→Tool adapter — 媒体任务暴露为 LLM 可调工具（platform-integration-gaps 决策 5）。
 *
 * 对齐 connectors 的 connectorActionsToTools 先例（能力流出到工具面）：
 * - name = `media_<jobType>`（如 media_ocr）
 * - execute = submit → 轮询 get（50ms 间隔，timeoutMs 缺省 120s）→ 终态提取
 * - completed：result 优先（理解/OCR 类结构化产出），无 result 时返回 outputs
 *   资产元数据（生成类 blob 产物）
 * - failed/cancelled → success:false + error；超时 → success:false + jobId
 *   （长任务引导调用方后续 get 查询，Tool 协议无进度通道）
 *
 * 门控不在此处：LLM 路径走 runner 三卡点（security-impl 已上移调度层）。
 */

import type { Tool, ToolDefinition, ToolResult } from "@zero/agent-types";
import type { MediaJobInput, MediaJobType, MediaService } from "./index.js";

/** OCR 任务缺省 inputSchema（params 约定字段，见契约注释） */
const OCR_SCHEMA: ToolDefinition["input_schema"] = {
  type: "object",
  properties: {
    path: { type: "string", description: "本地图片路径（必填）" },
    colors: {
      type: "array",
      items: { type: "string", enum: ["red", "green", "blue", "yellow", "orange", "purple"] },
      description: "存在即触发标注检测（如 [\"red\"]）",
    },
    lang: { type: "string", description: "识别语言，缺省 ch" },
    cropDir: { type: "string", description: "标注区域裁剪 PNG 落盘目录" },
  },
  required: ["path"],
};

const EMPTY_SCHEMA: ToolDefinition["input_schema"] = { type: "object", properties: {}, required: [] };

export interface MediaJobToToolOptions {
  /** 工具描述（缺省按 jobType 生成） */
  description?: string;
  /** 工具入参 schema（缺省：ocr 用约定字段 schema，其余空 object） */
  schema?: ToolDefinition["input_schema"];
  /** 轮询间隔 ms（缺省 50） */
  pollIntervalMs?: number;
  /** 等待终态超时 ms（缺省 120000；超时返回 jobId 供后续 get） */
  timeoutMs?: number;
}

const DEFAULT_DESCRIPTIONS: Partial<Record<MediaJobType, string>> = {
  ocr: "识别本地图片中的文字（含可选的彩色标注检测）。返回结构化结果：fullText / textLines（含置信度与 bbox）/ annotations（标注命中）。",
};

export function mediaJobToTool(
  service: MediaService,
  jobType: MediaJobType,
  options: MediaJobToToolOptions = {},
): Tool {
  const definition: ToolDefinition = {
    name: `media_${jobType}`,
    description: options.description ?? DEFAULT_DESCRIPTIONS[jobType] ?? `Submit a ${jobType} media job and wait for completion.`,
    input_schema: options.schema ?? (jobType === "ocr" ? OCR_SCHEMA : EMPTY_SCHEMA),
  };
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const timeoutMs = options.timeoutMs ?? 120_000;

  return {
    definition,
    execute: async (params: Record<string, unknown>): Promise<ToolResult> => {
      let jobId: string;
      try {
        const input: MediaJobInput = { type: jobType, params };
        const job = await service.submit(input);
        jobId = job.jobId;
      } catch (err) {
        return { success: false, data: null, error: err instanceof Error ? err.message : String(err) };
      }

      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const job = await service.get(jobId);
        if (!job) {
          return { success: false, data: null, error: `media job not found: ${jobId}` };
        }
        if (job.status === "completed") {
          if (job.result !== undefined) {
            return { success: true, data: job.result };
          }
          // 生成类任务：返回 outputs 资产元数据（blob ref + provenance）
          return {
            success: true,
            data: job.outputs.map((a) => ({ assetId: a.assetId, kind: a.kind, ref: a.ref, mimeType: a.mimeType })),
          };
        }
        if (job.status === "failed" || job.status === "cancelled") {
          return { success: false, data: null, error: job.error ?? `job ${job.status}` };
        }
        if (Date.now() > deadline) {
          return {
            success: false,
            data: null,
            error: `media job timeout after ${timeoutMs}ms (jobId: ${jobId}; query later via get)`,
          };
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    },
  };
}
