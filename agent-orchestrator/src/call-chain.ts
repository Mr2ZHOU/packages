/**
 * call-chain.ts —— 多 agent 调度链的环检测与深度上限。
 *
 * - chain 是从根 CEO 出发到当前 sub-agent 的角色 name 列表（不含当前角色自身）。
 * - delegate 和 handoff 共享一条 chain，二者都会消耗深度预算。
 */

export const DEFAULT_MAX_DEPTH = 3;

/** chain 中已存在 toRole（环） → 抛错；超深度 → 抛错。 */
export function checkChain(chain: string[], toRole: string, maxDepth = DEFAULT_MAX_DEPTH): void {
  if (!toRole) throw new Error("toRole is required");
  if (chain.length >= maxDepth) {
    throw new Error(
      `agent chain depth exceeded (max=${maxDepth}): ${[...chain, toRole].join(" → ")}`,
    );
  }
  if (chain.includes(toRole)) {
    throw new Error(`agent chain cycle: ${[...chain, toRole].join(" → ")}`);
  }
}

/** delegate 视角的检查（语义同 checkChain，分名只是为了在错误信息里清楚是哪种调度）。 */
export function checkDelegate(chain: string[], toRole: string, maxDepth = DEFAULT_MAX_DEPTH): void {
  try {
    checkChain(chain, toRole, maxDepth);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`delegate: ${msg}`);
  }
}

/** handoff 视角的检查。额外可在调用方限制 canHandoff 白名单。 */
export function checkHandoff(chain: string[], toRole: string, maxDepth = DEFAULT_MAX_DEPTH): void {
  try {
    checkChain(chain, toRole, maxDepth);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`handoff: ${msg}`);
  }
}
