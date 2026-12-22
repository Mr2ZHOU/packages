/**
 * 插件系统类型定义。
 *
 * ZeroPlugin 是所有扩展的统一契约：
 * - id 从字面量联合类型改为 string（kebab-case），新增插件无需修改类型定义；
 * - dependencies 声明插件间依赖，PluginRegistry 按拓扑序初始化；
 * - destroy?() 预留优雅卸载（本变更不实现运行时卸载流程）。
 *
 * PluginContext 不在此定义（它依赖 FastifyInstance / ProviderRegistry / Vault / Config，
 * 这些在 apps/server 侧），由 apps/server/src/plugins/types.ts 定义。
 *
 * 这里只定义不依赖外部类型的 ZeroPlugin 基础接口——register/destroy 的参数类型
 * 用泛型 TCtx，让 apps/server 侧用 PluginContext 实例化。
 */
export interface ZeroPlugin<TCtx = unknown> {
  /** 唯一标识，kebab-case */
  readonly id: string;
  /** semver，用于日志和未来版本兼容检查 */
  readonly version: string;
  /** 依赖的其他插件 id（PluginRegistry 按拓扑序初始化） */
  readonly dependencies?: string[];

  /**
   * 注册插件能力。
   * 在此向 ctx 中的各能力注册表注册：compactorRegistry / toolRegistry 等。
   * 也可直接操作 app（注册路由）。
   */
  register(ctx: TCtx): void | Promise<void>;

  /** 优雅卸载：停止子进程、关闭资源等。可返回 Promise。 */
  destroy?(): void | Promise<void>;
}
