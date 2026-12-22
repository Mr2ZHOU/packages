/**
 * 端口转发契约（host-dual-mode 变更 D6）。
 *
 * 双形态语义：
 * - 本机形态：no-op——进程同机，open 即返回，localhost 直连即达
 * - 远端形态：ssh2 forwardOut——本地 listen socket 经 SSH 通道转发到
 *   远端 remoteHost:remotePort（与 `ssh -L` 等效，免外部进程）
 *
 * 消费方：
 * - (b) 预览：ProcessManager spawn dev server（显式端口）+ open forward
 *   → Windows 浏览器/webview 访问 localhost:localPort
 * - (c) webview 面板：Electron 本机专属 UI，不进平台契约
 * - (a) 未来 agent headless 浏览器：复用同一 open/close 语义转发 CDP 9222，
 *   零契约改动（host-dual-mode spec port-forward「未来 CDP 通道预留」）
 */

/** 转发创建参数 */
export interface PortForwardSpec {
  /** 本地监听端口（0 = 随机分配，实际端口见 PortForward.localPort） */
  localPort: number;
  /** 远端目标主机（通常 127.0.0.1——远端进程监听回环） */
  remoteHost: string;
  /** 远端目标端口 */
  remotePort: number;
}

/** 单条转发句柄 */
export interface PortForward {
  /** 管理器内唯一 id */
  readonly forwardId: string;
  /** 实际本地监听端口（spec.localPort 为 0 时由系统分配） */
  readonly localPort: number;
  readonly remoteHost: string;
  readonly remotePort: number;
  /** 关闭转发（幂等：已关闭返回 false） */
  close(): Promise<boolean>;
}

/** 端口转发管理器（本机 no-op 实现 / 远端 ssh2 forwardOut 实现） */
export interface PortForwardManager {
  /**
   * 打开转发。localPort 被占用时抛明确错误（不自动换端口——预览 URL
   * 需要稳定端口）；localPort=0 时系统分配。
   */
  open(spec: PortForwardSpec): Promise<PortForward>;
  /** 按 id 关闭转发；不存在返回 false */
  close(forwardId: string): Promise<boolean>;
  /** 全部活跃转发 */
  list(): PortForward[];
}
