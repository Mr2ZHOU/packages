export interface Command {
  name: string;
  /** "/xxx" */
  trigger: string;
  description: string;
  body: string;
  builtin: boolean;
  source?: string;
}

/** 所有「按 name 加载并可被覆盖」的素材的共同基底 */
export interface NamedDefinition {
  name: string;
  builtin: boolean;
}
