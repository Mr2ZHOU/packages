export interface Rule {
  name: string;
  description: string;
  /** true → 始终注入到 system */
  alwaysApply: boolean;
  /** Phase 2 用：路径匹配触发；Phase 1 仅保存 */
  globs: string[];
  /** rule 正文 */
  body: string;
  builtin: boolean;
  source?: string;
}
