import { FileMemoryEngine } from "./index.js";
import type { MemoryEngine } from "./index.js";

// 契约形状检查：FileMemoryEngine 可赋给 MemoryEngine
const engine: MemoryEngine = new FileMemoryEngine({ filePath: "/tmp/should-not-be-written-by-smoke.json" });
void engine;

// 契约方法签名存在性（编译期验证）：write 的 scopeKey 在 options 内、list 存在
type Check = [
  Parameters<MemoryEngine["write"]> extends [content: string, options?: { scopeKey?: string; supersedeId?: string }] ? true : false,
  Parameters<MemoryEngine["list"]> extends [options?: { scopeKey?: string; limit?: number }] ? true : false,
];
const check: Check = [true, true];
void check;
