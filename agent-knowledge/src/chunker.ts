/**
 * 结构感知 chunker（design 决策 6）。
 *
 * 按标题/段落边界切分，记录精确 startOffset/endOffset（引用跳转依赖）。
 * 默认值对齐 IdeIndexingConfig.chunker 语义（maxChunkSize/minChunkSize/overlap）。
 */

export interface ChunkerOptions {
  /** 单 chunk 最大字符数（默认 1200） */
  maxChunkSize?: number;
  /** 单 chunk 最小字符数（低于则并入相邻块；默认 100） */
  minChunkSize?: number;
  /** 相邻 chunk 重叠字符数（默认 120） */
  overlap?: number;
}

export interface TextChunk {
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const DEFAULTS = { maxChunkSize: 1200, minChunkSize: 100, overlap: 120 } as const;

/** 标题行：markdown # 或「第X章/节」或短行尾冒号 */
const HEADING_RE = /^#{1,6}\s+\S|^(?:第[一二三四五六七八九十百千0-9]+[章节部分回])\s*\S|^.{0,40}：\s*$/;

/**
 * 切分文本为 chunk 序列。
 * 策略：先按标题/空行切候选段，超长的段按 maxChunkSize 硬切（带 overlap），
 * 过短的候选并入前一块。
 */
export function chunkText(content: string, options: ChunkerOptions = {}): TextChunk[] {
  const max = options.maxChunkSize ?? DEFAULTS.maxChunkSize;
  const min = options.minChunkSize ?? DEFAULTS.minChunkSize;
  const overlap = Math.min(options.overlap ?? DEFAULTS.overlap, Math.floor(max / 2));

  // 1. 按标题/段落边界切候选段（保留偏移）
  const segments: TextChunk[] = [];
  let segStart = 0;
  const lines = content.split("\n");
  let offset = 0;
  let prevWasHeading = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isBoundary =
      i > 0 && (HEADING_RE.test(line) || (line.trim() === "" && !prevWasHeading));
    if (isBoundary && offset - segStart > 0) {
      segments.push({ text: content.slice(segStart, offset), startOffset: segStart, endOffset: offset });
      segStart = offset;
    }
    prevWasHeading = HEADING_RE.test(line);
    offset += line.length + 1; // +1 = \n
  }
  if (segStart < content.length) {
    segments.push({ text: content.slice(segStart), startOffset: segStart, endOffset: content.length });
  }

  // 2. 超长段硬切（带 overlap），过短段并入前一块
  const out: TextChunk[] = [];
  for (const seg of segments) {
    if (seg.text.length > max) {
      // 硬切：步长 = max - overlap
      let start = seg.startOffset;
      while (start < seg.endOffset) {
        const end = Math.min(start + max, seg.endOffset);
        out.push({ text: content.slice(start, end), startOffset: start, endOffset: end });
        if (end >= seg.endOffset) break;
        start = end - overlap;
      }
    } else if (
      out.length > 0 &&
      seg.text.length < min &&
      out[out.length - 1]!.text.length + seg.text.length <= max
    ) {
      // 过短：并入前一块
      const prev = out[out.length - 1]!;
      out[out.length - 1] = {
        text: prev.text + seg.text,
        startOffset: prev.startOffset,
        endOffset: seg.endOffset,
      };
    } else {
      out.push(seg);
    }
  }

  // 过滤纯空白 chunk
  return out.filter((c) => c.text.trim().length > 0);
}
