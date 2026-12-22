/**
 * PTY 会话契约 — 交互式伪终端抽象（pty-executor 变更，与 ShellExecutor 并列）。
 *
 * 三态生命周期（exit ≠ 销毁，对齐 VS Code 死面板行为）：
 *
 *   create(opts)
 *       │
 *       ▼
 *   ┌───────────┐
 *   │  running   │  write/resize 有效；onData 持续
 *   └──────┬────┘
 *          │  进程自然退出  或  kill()（SIGTERM→宽限→SIGKILL）
 *          ▼
 *   ┌───────────┐
 *   │  exited    │  onExit 恰好一次；exitInfo 有值
 *   │ (缓冲保留)  │  write/resize 静默丢弃；kill() 幂等 no-op
 *   └──────┬────┘
 *          │  dispose()
 *          ▼
 *   ┌───────────┐
 *   │  disposed  │  缓冲释放；list() 移除；get/replay 返回 null
 *   └───────────┘
 *
 * 远程兼容三点（RemotePtyExecutor 2.13 零 BREAKING 前提，ssh2 Client.shell
 * 原生支持 pty-req 已验证）：
 * 1. env 为 Record<string, string>（ssh2 shell 的 env 语义一致）
 * 2. resize 为独立方法（ssh2 chan.setWindow(cols, rows) 是会话级操作，
 *    不能合并进 write）
 * 3. exitCode 平台语义可能不同（本地 waitpid 退出码 / ssh2 channel close
 *    语义）——本契约只承诺「0 = 正常」
 */

/** 会话退出信息（onExit 载荷与 PtySession.exitInfo 同形） */
export interface PtyExitInfo {
  /** 退出码；平台语义可能不同（本地 waitpid / ssh2 channel close），0 = 正常 */
  readonly exitCode: number;
  /** 终止信号（如 "SIGTERM"）；正常退出为 undefined */
  readonly signal?: string;
}

/** 会话创建参数（全部可配；shell 缺省由平台决定 bash / PowerShell） */
export interface PtyCreateOptions {
  /** shell 可执行文件或路径（缺省：Unix bash / Windows PowerShell） */
  shell?: string;
  /** shell 参数（如 bash -l 的 ["-l"]） */
  args?: string[];
  /** 工作目录（cwd 跟随工作区） */
  cwd?: string;
  /** 初始列数（缺省 80） */
  cols?: number;
  /** 初始行数（缺省 24） */
  rows?: number;
  /**
   * 额外环境变量（合并进进程环境）。
   * 形状契约：Record<string, string>——远程实现（ssh2）env 语义一致。
   */
  env?: Record<string, string>;
  /** 输出环形缓冲上限字节（缺省 1MB；满丢头部——回看最近输出优先） */
  bufferCapBytes?: number;
  /** kill 宽限期 ms（缺省 2000；SIGTERM 后等待，超时 SIGKILL） */
  killGraceMs?: number;
}

/** 单个 PTY 会话句柄（三态生命周期，见文件头状态机） */
export interface PtySession {
  readonly terminalId: string;
  /**
   * undefined = running；有值 = exited（与 onExit 载荷同形）。
   * disposed 后对象不再从 get()/list() 返回，此属性无意义。
   */
  readonly exitInfo?: PtyExitInfo;
  /**
   * 写入 stdin。exited 后静默丢弃（不抛错）——对齐 VS Code 死面板输入
   * 行为：用户在已退出的 shell 里敲字是正常 UI 状态。
   */
  write(data: string): void;
  /**
   * 调整窗口尺寸。独立方法（远程兼容：ssh2 setWindow 是会话级操作）。
   * exited 后静默丢弃。
   */
  resize(cols: number, rows: number): void;
  /**
   * 终止进程：SIGTERM → killGraceMs 宽限 → SIGKILL。
   * 幂等：exited 后调用为 no-op（返回已完成的 exit）。
   */
  kill(): Promise<PtyExitInfo>;
  /**
   * 释放会话：若 alive 先 kill() 并等 exit（含宽限期，故 dispose 最长
   * 耗时 ≈ 宽限期）→ 释放缓冲 → list() 移除。
   * 幂等：不存在或已 disposed 返回 false。
   */
  dispose(): Promise<boolean>;
  /** 流式输出订阅；返回取消函数。exited 后不再有 data 事件。 */
  onData(handler: (chunk: string) => void): () => void;
  /** 退出事件订阅；恰好触发一次；返回取消函数。 */
  onExit(handler: (info: PtyExitInfo) => void): () => void;
}

/** 会话列表项（UI 列表场景布尔够用；exitInfo 语义见 PtySession） */
export interface PtySessionInfo {
  readonly terminalId: string;
  /** false = exited（缓冲保留可回看）；disposed 会话不在列表中 */
  readonly alive: boolean;
}

/** 回放结果：data 为 sinceByte 起的输出，nextByte 为增量同步游标 */
export interface PtyReplayResult {
  readonly data: string;
  readonly nextByte: number;
}

/**
 * PTY 会话管理器（平台实现入口）。
 * 实例应活在长驻进程（2.13 Electron main）——UI 进程（renderer）死亡
 * 不影响会话，重连后 list() → replay() → 续 onData 即恢复。
 */
export interface PtyExecutor {
  /** 创建会话；外部依赖缺失（node-pty 未装 / ConPTY 不可用）时抛明确错误（诚实降级） */
  create(opts?: PtyCreateOptions): Promise<PtySession>;
  /** 按 id 查会话；disposed 或不存在返回 null */
  get(terminalId: string): Promise<PtySession | null>;
  /** 列出全部会话（含 exited：alive false）；disposed 不在列表 */
  list(): Promise<PtySessionInfo[]>;
  /**
   * 重连回放：返回 sinceByte（缺省 0）起的缓冲输出与 nextByte 游标。
   * running 与 exited 会话均可用（重连通用机制，非 exit 专属）；
   * disposed 或不存在返回 null。
   */
  replay(terminalId: string, sinceByte?: number): Promise<PtyReplayResult | null>;
}
