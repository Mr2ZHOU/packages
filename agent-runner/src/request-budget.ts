export interface RequestBudgetInput {
  windowTokens: number;
  outputReserveTokens: number;
  system: string;
  messages: unknown[];
  tools?: unknown[];
  safetyMarginTokens?: number;
  /** Ratio based on a comparable single request's actual prompt usage; never reduces an estimate. */
  calibrationFactor?: number;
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
  source: "utf8-conservative-estimate";
}

/** Conservative UTF-8 accounting for text and explicit provider estimates for image blocks. */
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
  const textBytes = Buffer.byteLength(JSON.stringify({system:input.system,messages:stripImages(input.messages),tools:input.tools ?? []}), "utf8");
  const inputTokens = Math.ceil((textBytes + input.messages.length * 8 + (input.tools?.length ?? 0) * 16 + imageTokens) * factor);
  const totalTokens = inputTokens + input.outputReserveTokens + margin;
  return { windowTokens:input.windowTokens, inputTokens, imageTokens, outputReserveTokens:input.outputReserveTokens, safetyMarginTokens:margin, totalTokens, remainingTokens:input.windowTokens-totalTokens, fits:totalTokens<=input.windowTokens && (unknownImageCount===0 || input.allowUnknownImageTokens === true), unknownImageCount, source:"utf8-conservative-estimate" };
}
