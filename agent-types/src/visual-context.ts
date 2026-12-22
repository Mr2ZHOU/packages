/**
 * Vision preprocessor output for a single image (方案 C 持久化摘要).
 *
 * 保留决策（agent-media-impl，tasks 2.9 裁决）：本类型**保留在 agent-types**，
 * 不迁移至 agent-media——依赖方向论证：media → types 是能力包既有方向，
 * runner/compact 消费本类型也是现状；迁移会造成 runner 反向依赖能力包。
 * 产出方：agent-media 的 image-understand 任务（云视觉 provider，留位）或
 * 宿主组合管线（OcrResult.textLines → structured.ocrSegments + OCR 文本 →
 * 文本 LLM → summary/detail，meta.model = "composed"）。
 */
export interface ImageUnderstanding {
  imageIndex: number;
  /** 1-2 句，UI 展示 */
  summary: string;
  /** 任务导向长描述，注入 reasoning runner */
  detail: string;
  structured?: {
    visibleText?: string[];
    /** OCR 富形态注入位（agent-media OcrResult.textLines 直填） */
    ocrSegments?: Array<{ text: string; bbox: [number, number, number, number]; confidence: number }>;
    uiElements?: Array<{ role: string; label: string; state?: string }>;
    colors?: Array<{ region: string; value: string }>;
    anomalies?: string[];
  };
  meta: {
    /** 产出方 provider 标识："paddle-ocr" / "composed" / 云视觉模型名 */
    model: string;
    durationMs: number;
    limitations?: string[];
  };
}
