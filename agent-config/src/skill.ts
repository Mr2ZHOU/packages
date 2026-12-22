export interface SkillReference {
  /** 相对路径（相对于 config/skills/<name>/） */
  path: string;
  summary: string;
}

/** 技能目录下的文件树节点（含子目录与非 md 文件） */
export interface SkillFileNode {
  /** 相对路径（相对于 config/skills/<name>/） */
  path: string;
  name: string;
  /** 文件大小（字节）；目录为 0 */
  size: number;
  /** 是否目录 */
  directory: boolean;
  /** 子节点（仅目录有） */
  children?: SkillFileNode[];
}

/** auth.json 凭证条目 */
export interface SkillAuthEntry {
  key: string;
  /**
   * @deprecated 明文值落盘（secret: true 时）将在 secrets 收敛后移除。
   * 新配置应使用 secretRef 引用 agent-secrets store（如 "tool.github.token"），
   * 执行时经 store.get 取值注入；存量明文用 secrets-import 迁移后从配置删除。
   */
  value: string;
  /** 是否敏感（前端展示时遮罩） */
  secret: boolean;
  /** agent-secrets store 引用（secret: true 时推荐；优先于 value） */
  secretRef?: string;
}

export interface Skill {
  name: string;
  description: string;
  /** 注入到 system 的工作流说明 */
  body: string;
  references: SkillReference[];
  /** 完整文件树（含 scripts/ 等非 md 子目录文件） */
  files: SkillFileNode[];
  /** config/skills/<name>/ 目录绝对路径 */
  source: string;
  builtin: boolean;
}
