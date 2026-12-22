import type { OrchestratorCommand, OrchestratorRole, OrchestratorRule, OrchestratorSkill } from "./role-contract.js";

/**
 * 进程内角色 / skill / rule / command 注册表（接口）。
 *
 * 此接口在共享包内只读：Orchestrator 在 sub-agent 调度时需要按 name 查角色，
 * 不需要 register / clear 等写操作（那是业务层 loader 的职责）。把读接口抽出
 * 来让 Orchestrator 不依赖 src/agents/registry.ts 的全局单例，便于 tree-shake
 * 与单测注入 mock。
 */
export interface AgentRegistry {
  getAgent(name: string): OrchestratorRole | undefined;
  getAllAgents(): OrchestratorRole[];
  getRule?(name: string): OrchestratorRule | undefined;
  getSkill?(name: string): OrchestratorSkill | undefined;
  getCommand?(name: string): OrchestratorCommand | undefined;
}
