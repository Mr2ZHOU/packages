/**
 * 记忆系统类型（已收敛）。
 *
 * 旧 MemoryManager / MemoryStore / EpisodicMemory / EntityMemory 等类型已删除
 * （agent-memory-impl 变更，platform-capability-contracts tasks 2.5）：
 * 记忆能力统一由 @zero/agent-memory 的 MemoryEngine / FileMemoryEngine 承载，
 * episodic/entity 结构化编码见 @zero/agent-memory 的 ./content 子路径约定。
 *
 * 保留本文件作为收敛说明锚点；hitl 立项（ConfidenceEvaluator 历史成功率）
 * 时基于新 MemoryEngine（engine.search + episodic 编码过滤 outcome）重写。
 */
