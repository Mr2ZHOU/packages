import type { Tool } from "@zero/agent-types";

/**
 * SkillReader —— 读取一个 skill 引用文档的轻量接口。
 *
 * 之所以抽接口而不是直接 import AgentLoader：本包不应依赖 @zero/agent-config 的具体
 * 加载流程，调用方（src/）把 `loader.readReference.bind(loader)` 包成 SkillReader
 * 注入即可。
 */
export interface SkillReader {
  readReference(skillName: string, relPath: string): string;
}

/**
 * `read_reference(skill, path)` —— 读取一个 skill 引用的文档全文。
 *
 * 角色只有在自己的 `skills` 引用列表里包含某个 skill 时才有意义调用它；
 * 工具本身不做角色侧校验（白名单已限制工具是否暴露），只校验 skill/path 合法性。
 */
export function createReadReferenceTool(reader: SkillReader): Tool {
  return {
    definition: {
      name: "read_reference",
      description:
        "读取一个 skill 引用的文档全文。仅当某个 skill 列了 references 时才适用。" +
        "参数：skill=skill 名，path=skill 目录下的相对路径（来自 references 列表）。",
      input_schema: {
        type: "object",
        properties: {
          skill: { type: "string", description: "skill name（与 SKILL.md 的 frontmatter name 一致）" },
          path: { type: "string", description: "相对于 config/skills/<skill>/ 的文档路径" },
        },
        required: ["skill", "path"],
      },
    },
    execute: async (params) => {
      try {
        const skill = String(params.skill || "");
        const p = String(params.path || "");
        if (!skill || !p) {
          return { success: false, data: null, error: "skill and path are required" };
        }
        const content = reader.readReference(skill, p);
        return { success: true, data: { skill, path: p, content } };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };
}
