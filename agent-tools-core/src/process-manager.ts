/**
 * 服务型子进程契约（host-dual-mode 变更；与 PtyExecutor 并列的进程抽象）。
 *
 * 分工边界：
 * - PtyExecutor：交互式终端（用户显式关面板、流式给 UI、三态生命周期）
 * - ProcessManager：服务型子进程（浏览器、dev server、cmd 批处理）——
 *   「用完即关」+ 宿主退出 killAll 兜底
 *
 * killTree 语义（host-dual-mode D2，实现 MUST 遵守）：
 * - Windows：taskkill /PID <pid> /T /F（child.kill() 只杀直接子进程，
 *   Chrome/dev server 会留僵尸树；Job Object 为备选实现，留接口位）
 * - Linux：detached spawn + process.kill(-pid, signal) 杀进程组
 * - killTree: false 时仅终止直接子进程（child.kill() 语义）
 *
 * 端口发现约定（host-dual-mode spec process-manager）：
 * dev server 动态端口以 spawn 参数显式指定为最简约定（如 args: ["--port", "3456"]）；
 * 输出解析 LISTEN 端口为后续增强，不得作为首版依赖。
 */

/** 进程退出信息（onExit 载荷与 ProcessHandle.exitInfo 同形） */
export interface ProcessExitInfo {
  /** 退出码；平台语义可能不同（本地 waitpid / taskkill 强杀），0 = 正常 */
  readonly exitCode: number | null;
  /** 终止信号（如 "SIGTERM"）；正常退出为 undefined */
  readonly signal?: string;
}

/** 进程创建参数 */
export interface ProcessSpec {
  /** 可执行文件（绝对路径或 PATH 可解析名） */
  cmd: string;
  /** 参数列表 */
  args?: string[];
  /** 工作目录 */
  cwd?: string;
  /** 额外环境变量（合并进进程环境；形状契约 Record<string, string>） */
  env?: Record<string, string>;
  /**
   * kill 时是否终止整个进程树（缺省 true——服务型进程默认带孙进程，
   * 如 Chrome 渲染进程、npm 派生的 node 子进程）。
   */
  killTree?: boolean;
  /**
   * kill 宽限期 ms（缺省 2000）：SIGTERM 后等待优雅退出，超时强杀
   * （Windows taskkill /F / Linux SIGKILL）。
   */
  killGraceMs?: number;
}

/** 单个服务型子进程句柄 */
export interface ProcessHandle {
  /** 管理器内唯一 id */
  readonly id: string;
  /** OS 进程 id；spawn 失败或已退出后可能为 undefined */
  readonly pid: number | undefined;
  /** undefined = running；有值 = exited（与 onExit 载荷同形） */
  readonly exitInfo?: ProcessExitInfo;
  /** stdout 流（服务型进程常需采摘输出，如 dev server 就绪日志） */
  readonly stdout: AsyncIterable<Buffer>;
  /** stderr 流 */
  readonly stderr: AsyncIterable<Buffer>;
  /** 等待退出；已退出立即 resolve */
  wait(): Promise<ProcessExitInfo>;
  /** 终止此进程（killTree 语义见文件头）；幂等：exited 后 no-op */
  kill(signal?: NodeJS.Signals): Promise<void>;
  /** 退出事件订阅；恰好触发一次；返回取消函数 */
  onExit(handler: (info: ProcessExitInfo) => void): () => void;
}

/**
 * 服务型子进程管理器（平台实现入口）。
 * 实例应活在长驻进程（2.13 Electron main / proxy-agent）——
 * 宿主退出前 MUST 调用 killAll() 兜底清理（best-effort：单点失败
 * 不阻塞其余清理与宿主退出）。
 */
export interface ProcessManager {
  /** 创建进程；spawn 失败（可执行文件不存在等）抛明确错误 */
  spawn(spec: ProcessSpec): Promise<ProcessHandle>;
  /** 按 id 查句柄；已退出进程仍可查到（exitInfo 有值），不存在返回 null */
  get(id: string): ProcessHandle | null;
  /** 全部句柄（含已退出未清理的） */
  list(): ProcessHandle[];
  /** 终止指定进程（killTree 语义见文件头）；不存在返回 */
  kill(id: string, signal?: NodeJS.Signals): Promise<void>;
  /** 终止全部存活进程（宿主退出兜底）；best-effort */
  killAll(): Promise<void>;
}
