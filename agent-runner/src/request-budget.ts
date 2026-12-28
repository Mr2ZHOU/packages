import { estimateTokens } from "./compact/token-counter.js";

export interface ObservedPromptUsage {
  /** Actual prompt_tokens reported by the provider on a comparable prior request. */
  promptTokens: number;
  /** CJK/ASCII heuristic token count (`estimatedTextTokens`) of that exact prior request. */
  estimatedTextTokens: number;
  /** Image tokens included in that prior request (defaults to 0). */
  imageTokens?: number;
}

export interface RequestBudgetInput {
  windowTokens: number;
  outputReserveTokens: number;
  system: string;
  messages: unknown[];
  tools?: unknown[];
  safetyMarginTokens?: number;
  /** Ratio based on a comparable single request's actual prompt usage; never reduces an estimate. */
  calibrationFactor?: number;
  /** Provider-reported prompt usage from an earlier round in the same run, used to anchor tokenizer density. */
  observedUsage?: ObservedPromptUsage;
  /** Return null when this provider/model cannot estimate the image. */
  estimateImageTokens?: (imageBlock: Readonly<Record<string, unknown>>) => number | null;
  allowUnknownImageTokens?: boolean;
}
export interface RequestBudget {
  windowTokens: number;
  inputTokens: number;
  imageTokens: number;
  outputReserveTokens: number;
  safetyMarginTokens: number;
  totalTokens: number;
  remainingTokens: number;
  fits: boolean;
  unknownImageCount: number;
  source: "utf8-conservative-estimate" | "provider-calibrated-estimate";
  rawTextBytes: number;
  estimatedTextTokens: number;
}

/** Conservative UTF-8 accounting by default, anchored by provider-reported prompt usage when available. */
export function estimateRequestBudget(input: RequestBudgetInput): RequestBudget {
  const integer = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (!integer(input.windowTokens) || input.windowTokens === 0 || !integer(input.outputReserveTokens)) throw new Error("Invalid context window or output reserve");
  const margin = input.safetyMarginTokens ?? Math.ceil(input.windowTokens * 0.1);
  if (!integer(margin)) throw new Error("Invalid safety margin");
  const factor = input.calibrationFactor ?? 1;
  if (!Number.isFinite(factor) || factor < 1) throw new Error("Invalid calibration factor");
  let imageTokens = 0, unknownImageCount = 0;
  const stripImages = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripImages);
    if (!value || typeof value !== "object") return value;
    const object = value as Record<string, unknown>;
    if (object.type === "image" || object.type === "image_url") {
      const estimate = input.estimateImageTokens?.(object) ?? null;
      if (estimate === null) { unknownImageCount++; if (!input.allowUnknownImageTokens) imageTokens += input.windowTokens; }
      else if (!integer(estimate) || estimate === 0) throw new Error("Invalid image token estimate");
      else imageTokens += estimate;
      return { type: object.type };
    }
    return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, stripImages(child)]));
  };
  const serialized = JSON.stringify({ system: input.system, messages: stripImages(input.messages), tools: input.tools ?? [] });
  const rawTextBytes = Buffer.byteLength(serialized, "utf8");
  const estimatedTextTokens = estimateTokens(serialized);
  let textTokenEstimate = rawTextBytes;
  let source: RequestBudget["source"] = "utf8-conservative-estimate";
  if (input.observedUsage) {
    const { promptTokens, estimatedTextTokens: obsEstimated, imageTokens: obsImage = 0 } = input.observedUsage;
    if (
      !Number.isFinite(promptTokens) || promptTokens <= 0
      || !Number.isFinite(obsEstimated) || obsEstimated <= 0
      || !Number.isFinite(obsImage) || obsImage < 0
    ) {
      throw new Error("Invalid observed prompt usage");
    }
    const obsTextTokens = Math.max(1, promptTokens - obsImage);
    const rawDensity = obsTextTokens / obsEstimated;
    const calibratedDensity = Math.max(0.85, rawDensity * 1.15);
    const calibratedText = Math.ceil(estimatedTextTokens * calibratedDensity);
    textTokenEstimate = calibratedText < rawTextBytes ? calibratedText : rawTextBytes;
    source = "provider-calibrated-estimate";
  }
  const inputTokens = Math.ceil((textTokenEstimate + input.messages.length * 8 + (input.tools?.length ?? 0) * 16 + imageTokens) * factor);
  const totalTokens = inputTokens + input.outputReserveTokens + margin;
  return {
    windowTokens: input.windowTokens,
    inputTokens,
    imageTokens,
    outputReserveTokens: input.outputReserveTokens,
    safetyMarginTokens: margin,
    totalTokens,
    remainingTokens: input.windowTokens - totalTokens,
    fits: totalTokens <= input.windowTokens && (unknownImageCount === 0 || input.allowUnknownImageTokens === true),
    unknownImageCount,
    source,
    rawTextBytes,
    estimatedTextTokens,
  };
}
