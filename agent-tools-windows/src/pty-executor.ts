/**
 * NodePtyExecutor — PtyExecutor 的 Windows 实现（node-pty ConPTY 后端）。
 *
 * pty-executor 变更 tasks 3.1：与 Unix 版同接口（dispose/replay/三态生命周期）；
 * ConPTY 可用性探测（Win10 1809+，不可用抛明确错误）。
 *
 * 验证状态：[implemented-untested]——本仓库开发环境为 WSL（无 ConPTY），
 * 需目标 Windows 机器或 CI 验证；验证路径：node --test dist/pty-executor.test.js
 * （PowerShell 会话 echo 往返 + exit 事件）。
 */

import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import type {
  PtyCreateOptions,
  PtyExecutor,
  PtyExitInfo,
  PtyReplayResult,
  PtySession,
  PtySessionInfo,
} from "@zero/agent-tools-core";

/** node-pty 原生模块的最小形状（避免编译期依赖其类型） */
interface NativePtyProcess {
  readonly pid?: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (exit: { exitCode: number; signal?: number }) => void): void;
}

interface NativePtyModule {
  spawn(file: string, args: string[], opts: Record<string, unknown>): NativePtyProcess;
  /** Windows ConPTY 可用性探测（node-pty 提供） */
  windowsPty?: { conpty: boolean; inDll: boolean } | undefined;
}

/** 环形缓冲：与 Unix 版同实现（cap 满丢头部；totalWritten 单调递增） */
class OutputRingBuffer {
  private chunks: string[] = [];
  private bytes = 0;
  private totalWritten = 0;

  constructor(readonly capBytes: number) {}

  append(chunk: string): void {
    const len = Buffer.byteLength(chunk, "utf8");
    this.chunks.push(chunk);
    this.bytes += len;
    this.totalWritten += len;
    while (this.bytes > this.capBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.bytes -= Buffer.byteLength(dropped, "utf8");
    }
  }

  read(sinceByte: number): { data: string; nextByte: number } | null {
    const bufferStart = this.totalWritten - this.bytes;
    if (sinceByte < bufferStart) return null;
    let remaining = sinceByte - bufferStart;
    let data = "";
    for (const chunk of this.chunks) {
      const len = Buffer.byteLength(chunk, "utf8");
      if (remaining >= len) {
        remaining -= len;
        continue;
      }
      data += remaining > 0 ? chunk.slice(remaining) : chunk;
      remaining = 0;
    }
    return { data, nextByte: this.totalWritten };
  }

  clear(): void {
    this.chunks = [];
    this.bytes = 0;
  }
}

class ConPtySession implements PtySession {
  readonly terminalId: string;
  private _exitInfo?: PtyExitInfo;
  private readonly dataHandlers = new Set<(chunk: string) => void>();
  private readonly exitHandlers = new Set<(info: PtyExitInfo) => void>();
  private readonly buffer: OutputRingBuffer;
  private readonly graceMs: number;

  constructor(
    terminalId: string,
    private readonly native: NativePtyProcess,
    opts: PtyCreateOptions,
    private readonly registry: Set<ConPtySession>,
    private readonly killTree: (pid: number) => Promise<void> = defaultConptyTaskkill,
  ) {
    this.terminalId = terminalId;
    this.graceMs = opts.killGraceMs ?? 2000;
    this.buffer = new OutputRingBuffer(opts.bufferCapBytes ?? 1024 * 1024);

    native.onData((data) => {
      this.buffer.append(data);
      for (const h of this.dataHandlers) h(data);
    });
    native.onExit(({ exitCode, signal }) => {
      if (this._exitInfo) return;
      this._exitInfo = { exitCode, signal: signal !== undefined ? String(signal) : undefined };
      for (const h of this.exitHandlers) h(this._exitInfo);
    });
  }

  get exitInfo(): PtyExitInfo | undefined {
    return this._exitInfo;
  }

  write(data: string): void {
    if (this._exitInfo) return;
    this.native.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this._exitInfo) return;
    this.native.resize(cols, rows);
  }

  async kill(): Promise<PtyExitInfo> {
    if (this._exitInfo) return this._exitInfo;
    // Windows：node-pty kill 不接受信号参数（ConPTY 内部 taskkill 语义）
    try { this.native.kill(); } catch {}
    const deadline = Date.now() + this.graceMs;
    while (!this._exitInfo && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!this._exitInfo && typeof this.native.pid === "number" && this.native.pid > 0) {
      await this.killTree(this.native.pid).catch(() => {});
      const forceDeadline = Date.now() + Math.min(this.graceMs, 2000);
      while (!this._exitInfo && Date.now() < forceDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (!this._exitInfo) {
      // 有界收尾：避免 ConPTY 句柄卡死导致应用退出无限阻塞
      this._exitInfo = { exitCode: -1, signal: "SIGKILL" };
      for (const h of this.exitHandlers) h(this._exitInfo);
    }
    return this._exitInfo;
  }

  async dispose(): Promise<boolean> {
    if (!this.registry.has(this)) return false;
    if (!this._exitInfo) await this.kill();
    this.buffer.clear();
    this.registry.delete(this);
    return true;
  }

  onData(handler: (chunk: string) => void): () => void {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }

  onExit(handler: (info: PtyExitInfo) => void): () => void {
    if (this._exitInfo) {
      handler(this._exitInfo);
      return () => {};
    }
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  readBuffer(sinceByte: number): { data: string; nextByte: number } | null {
    return this.buffer.read(sinceByte);
  }
}

function defaultConptyTaskkill(pid: number): Promise<void> {
  if (process.platform !== "win32") return Promise.resolve();
  return new Promise((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { cwd: os.tmpdir(), windowsHide: true }, () => {
      resolve();
    });
  });
}

export class NodePtyExecutor implements PtyExecutor {
  private readonly sessions = new Set<ConPtySession>();
  private seq = 0;
  private native: NativePtyModule | null = null;
  private nativeLoadError: string | null = null;
  private readonly defaultArgs: string[];
  private readonly killTree: (pid: number) => Promise<void>;

  constructor(options: { modulePath?: string; defaultArgs?: string[]; killTree?: (pid: number) => Promise<void> } = {}) {
    this.defaultArgs = options.defaultArgs ?? [];
    this.killTree = options.killTree ?? defaultConptyTaskkill;
    try {
      const require = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
      this.native = require(options.modulePath ?? "node-pty") as NativePtyModule;
    } catch (err) {
      this.nativeLoadError =
        `node-pty 未安装或加载失败（${err instanceof Error ? err.message : String(err)}）。` +
        `安装方式：从 ~/.zero/cache/node-pty-*.tgz 解压到 packages/agent-tools-windows/node_modules/node-pty，` +
        `并经 node-gyp rebuild 编译（需 node-addon-api）。`;
    }
  }

  availability(): { available: true } | { available: false; reason: string } {
    try { this.assertConptyAvailable(); return { available: true }; }
    catch (error) { return { available: false, reason: error instanceof Error ? error.message : String(error) }; }
  }

  /** ConPTY 可用性探测（Win10 1809+）；不可用时 create 抛明确错误 */
  private assertConptyAvailable(): void {
    if (!this.native) {
      throw new Error(this.nativeLoadError ?? "node-pty unavailable");
    }
    if (this.native.windowsPty && this.native.windowsPty.conpty === false) {
      throw new Error(
        "Windows ConPTY 不可用（需要 Windows 10 1809+ 或 Windows Server 2019+）。" +
          "老系统请升级操作系统；本实现不支持 conhost 遗留后端。",
      );
    }
  }

  async create(opts: PtyCreateOptions = {}): Promise<PtySession> {
    this.assertConptyAvailable();
    const shell = opts.shell ?? "powershell.exe";
    const cols = opts.cols ?? 80;
    const rows = opts.rows ?? 24;
    const native = this.native!.spawn(shell, opts.args ?? (opts.shell === undefined ? this.defaultArgs : []), {
      name: "Windows PowerShell",
      cols,
      rows,
      cwd: opts.cwd ?? os.homedir(),
      env: { ...process.env, ...(opts.env ?? {}) } as Record<string, string>,
      // ConPTY 专属：使用 conpty 而非 winpty 遗留后端
      useConpty: true,
      // DO NOT revert to false:
      // 1. The bundled ConPTY DLL closes its session directly without racing console-enumeration on shutdown.
      // 2. When Electron Fuse `runAsNode: false` is enabled, `node-pty/lib/windowsPtyAgent.js:184`
      //    falls back to `child_process.fork` if `useConptyDll !== true`, which breaks Windows terminals.
      useConptyDll: true,
    });
    const session = new ConPtySession(`pty-${++this.seq}-${Date.now().toString(36)}`, native, opts, this.sessions, this.killTree);
    this.sessions.add(session);
    return session;
  }

  async get(terminalId: string): Promise<PtySession | null> {
    for (const s of this.sessions) {
      if (s.terminalId === terminalId) return s;
    }
    return null;
  }

  async list(): Promise<PtySessionInfo[]> {
    return [...this.sessions].map((s) => ({
      terminalId: s.terminalId,
      alive: s.exitInfo === undefined,
    }));
  }

  async replay(terminalId: string, sinceByte = 0): Promise<PtyReplayResult | null> {
    for (const s of this.sessions) {
      if (s.terminalId === terminalId) return s.readBuffer(sinceByte);
    }
    return null;
  }
}
