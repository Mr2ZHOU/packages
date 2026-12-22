/**
 * MockPtyExecutor — PtyExecutor 测试夹具（pty-executor tasks 1.2）。
 *
 * 供 agent-tools-core 自测、2.11 TerminalService 测试与 stream 适配测试
 * 复用：脚本化输出、可控 exit、完整三态生命周期与 ring buffer 语义，
 * 零原生依赖。
 */

import type {
  PtyCreateOptions,
  PtyExecutor,
  PtyExitInfo,
  PtyReplayResult,
  PtySession,
  PtySessionInfo,
} from "./pty-contract.js";

/** 环形缓冲：cap 满丢头部（回看最近输出优先） */
class RingBuffer {
  private chunks: string[] = [];
  private bytes = 0;
  /** 全量输出的逻辑总字节数（含被丢弃头部——偏移量单调递增） */
  private totalWritten = 0;

  constructor(readonly capBytes: number) {}

  append(chunk: string): void {
    this.chunks.push(chunk);
    this.bytes += Buffer.byteLength(chunk, "utf8");
    this.totalWritten += Buffer.byteLength(chunk, "utf8");
    while (this.bytes > this.capBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.bytes -= Buffer.byteLength(dropped, "utf8");
    }
  }

  /** sinceByte 起的输出（0 = 缓冲内全量）；返回 null 表示偏移已超出缓冲（头部被丢） */
  read(sinceByte: number): { data: string; nextByte: number } | null {
    if (sinceByte < this.totalWritten - this.bytes) return null; // 头部已被丢弃
    let remaining = sinceByte - (this.totalWritten - this.bytes);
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

interface MockSessionRecord {
  session: MockPtySession;
  disposed: boolean;
}

export class MockPtySession implements PtySession {
  readonly terminalId: string;
  private _exitInfo?: PtyExitInfo;
  private readonly dataHandlers = new Set<(chunk: string) => void>();
  private readonly exitHandlers = new Set<(info: PtyExitInfo) => void>();
  private readonly buffer: RingBuffer;
  private readonly graceMs: number;

  constructor(
    terminalId: string,
    opts: PtyCreateOptions = {},
    private readonly registry: Set<MockSessionRecord>,
    private readonly record: MockSessionRecord,
  ) {
    this.terminalId = terminalId;
    this.graceMs = opts.killGraceMs ?? 50; // mock 用短宽限
    this.buffer = new RingBuffer(opts.bufferCapBytes ?? 1024 * 1024);
  }

  get exitInfo(): PtyExitInfo | undefined {
    return this._exitInfo;
  }

  /** 测试驱动：模拟进程输出 */
  emitData(chunk: string): void {
    if (this._exitInfo) return;
    this.buffer.append(chunk);
    for (const h of this.dataHandlers) h(chunk);
  }

  /** 测试驱动：模拟进程退出 */
  emitExit(info: PtyExitInfo): void {
    if (this._exitInfo) return;
    this._exitInfo = info;
    for (const h of this.exitHandlers) h(info);
  }

  write(data: string): void {
    if (this._exitInfo) return; // 静默丢弃
    // mock 不产生真实输出；测试可用 emitData 模拟回显
    void data;
  }

  resize(cols: number, rows: number): void {
    void cols;
    void rows;
    // exited 后静默丢弃（exitInfo 判断即静默）
  }

  async kill(): Promise<PtyExitInfo> {
    if (this._exitInfo) return this._exitInfo; // 幂等 no-op
    await new Promise((r) => setTimeout(r, this.graceMs));
    this.emitExit({ exitCode: 0, signal: "SIGTERM" });
    return this._exitInfo!;
  }

  async dispose(): Promise<boolean> {
    if (this.record.disposed) return false;
    this.record.disposed = true;
    if (!this._exitInfo) await this.kill();
    this.buffer.clear();
    this.registry.delete(this.record);
    return true;
  }

  onData(handler: (chunk: string) => void): () => void {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }

  onExit(handler: (info: PtyExitInfo) => void): () => void {
    // 已 exited：立即同步触发一次（订阅晚于退出的场景）
    if (this._exitInfo) {
      handler(this._exitInfo);
      return () => {};
    }
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  /** 测试驱动：读取缓冲（replay 的会话内实现） */
  readBuffer(sinceByte: number): { data: string; nextByte: number } | null {
    return this.buffer.read(sinceByte);
  }
}

export class MockPtyExecutor implements PtyExecutor {
  private readonly records = new Set<MockSessionRecord>();
  private seq = 0;
  /** 测试钩子：create 时可选注入初始输出脚本 */
  createScript?: (session: MockPtySession) => void;

  async create(opts: PtyCreateOptions = {}): Promise<PtySession> {
    const terminalId = `mock-pty-${++this.seq}`;
    const record: MockSessionRecord = { disposed: false } as MockSessionRecord;
    const session = new MockPtySession(terminalId, opts, this.records, record);
    record.session = session;
    this.records.add(record);
    if (this.createScript) this.createScript(session);
    return session;
  }

  async get(terminalId: string): Promise<PtySession | null> {
    for (const r of this.records) {
      if (r.session.terminalId === terminalId) return r.session;
    }
    return null;
  }

  async list(): Promise<PtySessionInfo[]> {
    return [...this.records].map((r) => ({
      terminalId: r.session.terminalId,
      alive: r.session.exitInfo === undefined,
    }));
  }

  async replay(terminalId: string, sinceByte = 0): Promise<PtyReplayResult | null> {
    for (const r of this.records) {
      if (r.session.terminalId === terminalId) {
        return r.session.readBuffer(sinceByte);
      }
    }
    return null;
  }
}
