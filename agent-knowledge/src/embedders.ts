/**
 * EmbeddingProvider 实现 — OpenAI 兼容 HTTP 客户端与确定性测试向量。
 *
 * - OpenAiCompatibleEmbedder：内置 fetch 调 /v1/embeddings，零依赖；
 *   密钥经 agent-secrets store 按 keyRef 读取（注入 getter，本包不依赖 secrets 包）。
 * - HashEmbedder：确定性 hash 向量，零网络，测试与离线场景用。
 */

import type { EmbeddingProvider } from "./index.js";

/** 密钥读取函数（宿主注入：通常为 (ref) => secretsStore.get(...)） */
export type SecretGetter = (keyRef: string) => Promise<string | null>;

export interface OpenAiCompatibleEmbedderOptions {
  /** OpenAI 兼容端点根（如 https://api.openai.com/v1 或网关地址） */
  baseUrl: string;
  /** embedding 模型名 */
  model: string;
  /** agent-secrets keyRef（如 "model.embedding.key"）；与 apiKey 二选一 */
  keyRef?: string;
  /** 直接传明文密钥（仅测试用；生产走 keyRef） */
  apiKey?: string;
  /** 向量维度（部分服务需要显式指定） */
  dimensions?: number;
  /** 单批文本数（默认 64） */
  batchSize?: number;
  /** 密钥读取器（keyRef 模式必填） */
  getSecret?: SecretGetter;
  /** 请求超时 ms（默认 30000） */
  timeoutMs?: number;
  /** 最大重试次数（默认 3，backoff 对齐 agent-runner DEFAULT_BACKOFF_MS 语义） */
  maxRetries?: number;
}

const DEFAULT_BACKOFF_MS = 500;

/** OpenAI 兼容 /v1/embeddings 客户端 */
export class OpenAiCompatibleEmbedder implements EmbeddingProvider {
  readonly dimensions?: number;
  readonly modelId: string;

  private readonly baseUrl: string;
  private readonly keyRef?: string;
  private readonly apiKey?: string;
  private readonly batchSize: number;
  private readonly getSecret?: SecretGetter;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(options: OpenAiCompatibleEmbedderOptions) {
    if (!options.keyRef && !options.apiKey) {
      throw new Error("OpenAiCompatibleEmbedder: keyRef 或 apiKey 必须提供其一");
    }
    if (options.keyRef && !options.getSecret) {
      throw new Error("OpenAiCompatibleEmbedder: keyRef 模式需要 getSecret 注入");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.modelId = options.model;
    this.keyRef = options.keyRef;
    this.apiKey = options.apiKey;
    this.dimensions = options.dimensions;
    this.batchSize = options.batchSize ?? 64;
    this.getSecret = options.getSecret;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 3;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const apiKey = await this.resolveApiKey();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      out.push(...(await this.embedBatch(batch, apiKey)));
    }
    return out;
  }

  private async resolveApiKey(): Promise<string> {
    if (this.apiKey) return this.apiKey;
    const secret = await this.getSecret!(this.keyRef!);
    if (!secret) {
      // 密钥值绝不进入错误信息
      throw new Error(`OpenAiCompatibleEmbedder: keyRef "${this.keyRef}" 在 secret store 中无值`);
    }
    return secret;
  }

  private async embedBatch(batch: string[], apiKey: string): Promise<number[][]> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, DEFAULT_BACKOFF_MS * 2 ** (attempt - 1)));
      }
      try {
        return await this.callOnce(batch, apiKey);
      } catch (err: unknown) {
        lastErr = err;
      }
    }
    throw lastErr;
  }

  private async callOnce(batch: string[], apiKey: string): Promise<number[][]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          input: batch,
          ...(this.dimensions ? { dimensions: this.dimensions } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`embeddings HTTP ${res.status}`);
      }
      const json = (await res.json()) as { data?: Array<{ index: number; embedding: number[] }> };
      if (!json.data || json.data.length !== batch.length) {
        throw new Error(`embeddings 返回数量不匹配：期望 ${batch.length}，实际 ${json.data?.length ?? 0}`);
      }
      // 按 index 还原顺序
      const sorted = [...json.data].sort((a, b) => a.index - b.index);
      return sorted.map((d) => d.embedding);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface HashEmbedderOptions {
  /** 向量维度（默认 256） */
  dimensions?: number;
}

/**
 * HashEmbedder — 确定性 hash 向量（测试/离线用）。
 * 同一文本永远返回相同向量；不同文本向量不同（碰撞概率随维度降低）。
 * 非语义向量：检索质量仅保证 keyword 路径，向量路径仅用于测试管线连通性。
 */
export class HashEmbedder implements EmbeddingProvider {
  readonly dimensions: number;
  readonly modelId = "hash-embedder";

  constructor(options: HashEmbedderOptions = {}) {
    this.dimensions = options.dimensions ?? 256;
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }

  private embedOne(text: string): number[] {
    const vec = new Array<number>(this.dimensions).fill(0);
    // 字符级 n-gram hash 累加：确定性 + 位置无关 + 频次敏感
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      const h = (c * 31 + i * 7) % this.dimensions;
      vec[h] += 1;
      const h2 = (c * 17 + (i + 1) * 13) % this.dimensions;
      vec[h2] += 0.5;
    }
    // 归一化
    let norm = 0;
    for (const v of vec) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    return vec.map((v) => v / norm);
  }
}
