/** 给 RunnerCallbacks 上挂的 `__xxx` 钩子触发，失败静默。 */
export function fireHook<K extends string>(cb: unknown, key: K, ...args: unknown[]): void {
  const rec = cb as Record<string, unknown>;
  const fn = rec[key];
  if (typeof fn === "function") {
    try {
      (fn as (...a: unknown[]) => void)(...args);
    } catch {
      // hook 失败不影响主流程
    }
  }
}

/** 把 outer 上以 `__` 开头的方法属性原样继承到新 callbacks 对象。 */
export function inheritHooks(outer: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const rec = outer as Record<string, unknown>;
  for (const k in rec) {
    if (k.startsWith("__")) {
      const v = rec[k];
      if (typeof v === "function") out[k] = v;
    }
  }
  return out;
}
