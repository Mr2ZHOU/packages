/**
 * act→Tool adapter — 连接器动作暴露为 LLM 可调工具。
 *
 * 方向澄清：不是把工具迁移进连接器，而是连接器动作可以流出到工具面。
 * listActions 描述符与 ToolDefinition.input_schema 同构，映射是十几行胶水：
 * - name = connector_<connectorId>_<action>
 * - paramsSchema → input_schema（缺省空 object schema）
 * - execute → connector.act(accountId, action, params, { idempotencyKey })
 *
 * 仅 capabilities 含 "act" 的连接器产生工具；纯拉连接器返回空数组。
 * 门控不在此处：LLM 路径走 agent-tools 三卡点（security-impl 已上移调度层）。
 */

import type { Tool, ToolDefinition, ToolResult } from "@zero/agent-types";
import type { Connector, ConnectorActionDescriptor } from "./index.js";

const EMPTY_SCHEMA = { type: "object" as const, properties: {}, required: [] };

/**
 * 将连接器的动作描述符映射为 Tool 数组（异步：先查 listActions 再生成）。
 *
 * 每个工具的 execute 调 connector.act 并透传 idempotencyKey（params 中的
 * `__idempotencyKey` 字段被剥离，不进入 action params）。
 *
 * @param connector 目标连接器（capabilities 须含 "act"）
 * @param accountId 动作执行的账户 id
 */
export async function connectorActionsToTools(
  connector: Connector,
  accountId: string,
): Promise<Tool[]> {
  if (!connector.capabilities.includes("act") || !connector.act || !connector.listActions) {
    return [];
  }
  const descriptors = await connector.listActions(accountId);
  return descriptors.map((d) => descriptorToTool(connector, accountId, d));
}

function descriptorToTool(
  connector: Connector,
  accountId: string,
  d: ConnectorActionDescriptor,
): Tool {
  const definition: ToolDefinition = {
    name: `connector_${connector.connectorId}_${d.action}`,
    description: d.description,
    input_schema:
      isObjectSchema(d.paramsSchema) ? d.paramsSchema : { ...EMPTY_SCHEMA },
  };
  const act = connector.act!.bind(connector);
  return {
    definition,
    execute: async (params: Record<string, unknown>): Promise<ToolResult> => {
      const { __idempotencyKey: idempotencyKey, ...actionParams } = params;
      try {
        const result = await act(
          accountId,
          d.action,
          actionParams,
          typeof idempotencyKey === "string" ? { idempotencyKey } : undefined,
        );
        return {
          success: result.ok,
          data: result.outputItemId !== undefined ? { outputItemId: result.outputItemId } : null,
          error: result.error,
        };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };
}

function isObjectSchema(v: unknown): v is ToolDefinition["input_schema"] {
  return (
    typeof v === "object" && v !== null && (v as { type?: unknown }).type === "object"
  );
}
