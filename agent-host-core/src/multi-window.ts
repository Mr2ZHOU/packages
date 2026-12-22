/**
 * 多窗口平台语义（host-app-platform-impl design D4/D5，spec host-multi-window）。
 *
 * 三层生命周期：
 * - app 级：PlatformContext / ApprovalUiBridge / HostAssembly / IpcTransportServer
 * - workspace 级：LSP server pool / CodeIndex / watcher（refcount，最后消费者离开才 dispose）
 * - window 级：terminal 会话 / composer 会话（随窗生灭）
 *
 * __windowId 传输元数据约定：window-scoped 调用（terminal create / composer plan）
 * 参数携带 `__windowId`（下划线前缀 = 传输元数据，同 `__route` 先例）；
 * domain handler 不感知——stripWindowMetadata 在装配层剥离。
 * ownership 记账（资源 id → windowId）支撑窗口 closed 时的资源清理。
 *
 * 单实例锁契约（数据完整性约束）：产品壳 MUST requestSingleInstanceLock——
 * 双进程 = 两个 PlatformContext 指向同一 dataRoot = 数据隔离被破坏
 * （secrets read-modify-write 竞态回归）。second-instance → 聚焦 + 开新窗
 * （锁进程不锁窗口）。锁开关随构建模式（dev 可关，产品构建必开）。
 */

/** 传输元数据键（下划线前缀 = 传输元数据，同 __route 先例） */
export const WINDOW_ID_KEY = "__windowId";

/** 从 domain 调用参数中剥离 __windowId（装配层调用；handler 收到纯业务参数） */
export function stripWindowMetadata<T extends Record<string, unknown>>(params: T): {
  params: Omit<T, typeof WINDOW_ID_KEY>;
  windowId: string | undefined;
} {
  const { [WINDOW_ID_KEY]: windowId, ...rest } = params;
  return {
    params: rest as Omit<T, typeof WINDOW_ID_KEY>,
    windowId: typeof windowId === "string" ? windowId : undefined,
  };
}

type Disposer = () => Promise<void> | void;

/**
 * WindowScopeRegistry — window 级资源 ownership 记账与清理。
 *
 * 宿主在 window-scoped 调用到达时 track(resourceId, windowId, disposer)；
 * 窗口 closed 事件 → releaseWindow(windowId) → 逐资源执行 disposer
 * （terminal kill / composer 会话终止），best-effort（单点失败不阻塞）。
 */
export class WindowScopeRegistry {
  /** resourceId → { windowId, disposer } */
  private readonly ownership = new Map<string, { windowId: string; disposer: Disposer }>();
  /** windowId → resourceId 集合（清理时遍历用） */
  private readonly byWindow = new Map<string, Set<string>>();

  /** 记录资源归属（同 resourceId 重复 track 覆盖——资源重建语义） */
  track(resourceId: string, windowId: string, disposer: Disposer): void {
    const prev = this.ownership.get(resourceId);
    if (prev) {
      // 资源重建：从旧窗口集合移除
      this.byWindow.get(prev.windowId)?.delete(resourceId);
    }
    this.ownership.set(resourceId, { windowId, disposer });
    let set = this.byWindow.get(windowId);
    if (!set) {
      set = new Set();
      this.byWindow.set(windowId, set);
    }
    set.add(resourceId);
  }

  /** 单资源显式释放（资源自身生命周期结束时调用，如 terminal dispose） */
  untrack(resourceId: string): void {
    const entry = this.ownership.get(resourceId);
    if (!entry) return;
    this.ownership.delete(resourceId);
    this.byWindow.get(entry.windowId)?.delete(resourceId);
  }

  /** 窗口关闭：清理该窗全部资源（best-effort，逐个尝试） */
  async releaseWindow(windowId: string): Promise<string[]> {
    const ids = [...(this.byWindow.get(windowId) ?? [])];
    const released: string[] = [];
    for (const id of ids) {
      const entry = this.ownership.get(id);
      if (!entry) continue;
      this.ownership.delete(id);
      try {
        await entry.disposer();
        released.push(id);
      } catch {
        // best-effort：单点失败不阻塞其余清理
      }
    }
    this.byWindow.delete(windowId);
    return released;
  }

  /** 查询资源归属（诊断/测试用） */
  ownerOf(resourceId: string): string | undefined {
    return this.ownership.get(resourceId)?.windowId;
  }

  /** 某窗口的存活资源数（诊断/测试用） */
  countFor(windowId: string): number {
    return this.byWindow.get(windowId)?.size ?? 0;
  }
}

/**
 * WorkspaceScopes — workspace 级资源 refcount（design D4）。
 *
 * 同一 workspace 被多个窗口消费时资源共享（refcount>1）；
 * acquire 递增、release 递减，归零触发 dispose 回调（LSP server 退出 /
 * watcher 取消 / index flush）。
 */
export class WorkspaceScopes {
  private readonly refcounts = new Map<string, number>();
  private readonly disposers = new Map<string, Disposer>();

  /**
   * @param rootId    workspace 根标识（rootId 或其组合键）
   * @param onFirst   refcount 0→1 时调用（惰性创建资源）
   * @param onLast    refcount 归零时调用（dispose 资源）
   */
  async acquire(
    rootId: string,
    onFirst?: () => Promise<void> | void,
  ): Promise<number> {
    const current = this.refcounts.get(rootId) ?? 0;
    if (current === 0 && onFirst) {
      await onFirst();
      this.disposers.delete(rootId); // onFirst 后由 registerDisposer 注册
    }
    const next = current + 1;
    this.refcounts.set(rootId, next);
    return next;
  }

  /** 注册归零时的 dispose 回调（acquire(onFirst) 之后调用） */
  registerDisposer(rootId: string, disposer: Disposer): void {
    this.disposers.set(rootId, disposer);
  }

  /** 释放一个消费者；返回剩余 refcount（-1 = 未知 root） */
  async release(rootId: string): Promise<number> {
    const current = this.refcounts.get(rootId);
    if (current === undefined) return -1;
    const next = current - 1;
    if (next <= 0) {
      this.refcounts.delete(rootId);
      const disposer = this.disposers.get(rootId);
      this.disposers.delete(rootId);
      if (disposer) {
        try {
          await disposer();
        } catch {
          // best-effort
        }
      }
      return 0;
    }
    this.refcounts.set(rootId, next);
    return next;
  }

  /** 当前 refcount（诊断/测试用） */
  count(rootId: string): number {
    return this.refcounts.get(rootId) ?? 0;
  }
}
