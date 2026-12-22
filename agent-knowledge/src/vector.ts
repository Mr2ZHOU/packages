/**
 * 向量序列化与几何原语。
 *
 * - f32 小端 BLOB ↔ Float32Array（store 层存储格式）
 * - 归一化（摄取层入库前做，检索时纯点积）
 * - 点积 top-K（流式扫描 + 小顶堆）
 */

/** Float32Array → f32 小端 Buffer */
export function vecToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

/** f32 小端 Buffer → Float32Array（零拷贝视图） */
export function bufferToVec(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

/** 就地归一化（返回新数组；零向量原样返回） */
export function normalize(vec: number[] | Float32Array): Float32Array {
  const out = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec);
  let norm = 0;
  for (let i = 0; i < out.length; i++) norm += out[i] * out[i];
  norm = Math.sqrt(norm);
  if (norm === 0) return out;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

/** 点积（两向量必须等长且已归一化 → 结果即 cosine） */
export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

export interface ScoredId {
  chunkId: string;
  score: number;
}

/**
 * top-K 小顶堆：流式收集最高分的 K 个元素。
 * 复杂度 O(n log k)，避免全量排序。
 */
export class TopKHeap {
  private items: ScoredId[] = [];

  constructor(private readonly k: number) {}

  push(chunkId: string, score: number): void {
    if (this.items.length < this.k) {
      this.items.push({ chunkId, score });
      this.siftUp(this.items.length - 1);
      return;
    }
    if (score <= this.items[0]!.score) return;
    this.items[0] = { chunkId, score };
    this.siftDown(0);
  }

  /** 降序返回 top-K */
  toArray(): ScoredId[] {
    return [...this.items].sort((a, b) => b.score - a.score);
  }

  private siftUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[parent]!.score <= this.items[i]!.score) break;
      [this.items[parent], this.items[i]] = [this.items[i]!, this.items[parent]!];
      i = parent;
    }
  }

  private siftDown(i: number): void {
    for (;;) {
      const l = 2 * i + 1;
      const r = 2 * i + 2;
      let smallest = i;
      if (l < this.items.length && this.items[l]!.score < this.items[smallest]!.score) smallest = l;
      if (r < this.items.length && this.items[r]!.score < this.items[smallest]!.score) smallest = r;
      if (smallest === i) break;
      [this.items[smallest], this.items[i]] = [this.items[i]!, this.items[smallest]!];
      i = smallest;
    }
  }
}

/**
 * RRF（Reciprocal Rank Fusion，k=60）排名融合。
 * 输入多路排名（每路为 chunkId 有序数组），输出融合后的降序排名。
 * score 归一化：rrf / (rrf + 1)，仅作展示排序用，非语义相似度。
 */
export function rrfFuse(rankings: string[][], k = 60): Array<{ chunkId: string; score: number }> {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((chunkId, i) => {
      scores.set(chunkId, (scores.get(chunkId) ?? 0) + 1 / (k + i + 1));
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([chunkId, rrf]) => ({ chunkId, score: rrf / (rrf + 1) }));
}
