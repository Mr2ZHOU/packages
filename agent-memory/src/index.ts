/**
 * Memory engine contracts — Agent 记忆引擎公共契约 + FileMemoryEngine 实现。
 *
 * 扁平记录模型：MemoryRecord.content 为正文（结构化编码由 ./content 子路径
 * 定义 episodic/entity 约定），引擎负责存储、检索、置信度、冲突与遗忘。
 * 实现后端：FileMemoryEngine（单 JSON 文件，./file-engine）；
 * SQLite 后端留接口位（随 2.13 Electron 侧 node:sqlite spike 后再议）。
 */

export * from "./engine-contract.js";
export * from "./file-engine.js";
export * from "./content.js";
export * from "./stats.js";

export * from "./sqlite-engine.js";
