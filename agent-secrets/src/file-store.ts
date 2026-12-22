/**
 * FileSecretStore — 加密文件后端（agent-secrets-impl 决策 1/2/3/4）。
 *
 * - master key：HKDF 机器绑定派生（machine-id → IOPlatformUUID → MachineGuid
 *   → boot_id+hostname 回退 → 全缺 fail-closed）
 * - 文件布局：magic(4B) + version(1B) + nonce(12B) + AES-256-GCM 密文
 *   （AAD 绑定 magic+version 防裁剪）；记录为 scope:qualifier?:key 复合键 JSON
 * - 原子写（tmp + rename）；文件权限 0600
 * - scope 隔离：list 不跨 scope/qualifier
 * - refresh 返回 null（刷新职责在 connector，见契约）
 * - 实现层 onChange 回调（非契约）：set/delete 后通知，供 redactor reload 接线
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir, hostname } from "node:os";
import type { SecretRecord, SecretRef, SecretScope, SecretStore } from "./contracts.js";

const MAGIC = Buffer.from("CRWS", "ascii");
const VERSION = 1;
const KEY_LEN = 32;
const NONCE_LEN = 12;
/** HKDF 固定 salt（非机密；机器绑定强度来自 machineId，不来自 salt 保密） */
const HKDF_SALT = Buffer.from("zero-agent-secrets-v1", "ascii");
const HKDF_INFO = Buffer.from("file-secret-store-master-key", "ascii");

/** The file exists but its contents cannot be decrypted or decoded. */
export class SecretStoreDecryptError extends Error {
  readonly code = "SECRET_STORE_DECRYPT_FAILED";
  constructor(cause: unknown) {
    super(`[agent-secrets] 加密文件不可解密（可能被篡改、损坏，或来自其他机器/克隆）：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "SecretStoreDecryptError";
  }
}

/** 存储记录（密文内的 JSON 形状） */
interface StoredRecord {
  value: string;
  updatedAt: string;
  expiresAt?: string;
}

/** 复合键：scope:qualifier?:key */
export function compositeKey(ref: SecretRef): string {
  return ref.qualifier ? `${ref.scope}:${ref.qualifier}:${ref.key}` : `${ref.scope}:${ref.key}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// master key 派生（决策 2）
// ─────────────────────────────────────────────────────────────────────────────

async function readIfPossible(path: string): Promise<string | null> {
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    const content = await readFile(path, "utf8");
    return content.trim() || null;
  } catch {
    return null;
  }
}

/** macOS：IOPlatformUUID（ioreg 输出解析，避免依赖 ioreg 之外的二进制） */
async function macPlatformUuid(): Promise<string | null> {
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const { stdout } = await run("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
    const m = stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Windows：注册表 MachineGuid（reg query，无 PowerShell 依赖） */
async function windowsMachineGuid(): Promise<string | null> {
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const { stdout } = await run("reg", ["query", `HKLM\\SOFTWARE\\Microsoft\\Cryptography`, "/v", "MachineGuid"]);
    const m = stdout.match(/MachineGuid\s+REG_SZ\s+(\S+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * 机器标识读取链：/etc/machine-id → /var/lib/dbus/machine-id → IOPlatformUUID
 * → MachineGuid → boot_id+hostname 哈希回退 → 全缺抛错（fail-closed）。
 */
export async function resolveMachineId(): Promise<string> {
  const direct = (await readIfPossible("/etc/machine-id")) ?? (await readIfPossible("/var/lib/dbus/machine-id"));
  if (direct) return direct;

  if (process.platform === "darwin") {
    const uuid = await macPlatformUuid();
    if (uuid) return uuid;
  }
  if (process.platform === "win32") {
    const guid = await windowsMachineGuid();
    if (guid) return guid;
  }

  const bootId = await readIfPossible("/proc/sys/kernel/random/boot_id");
  if (bootId) {
    // 回退：boot_id + hostname 哈希（容器内 boot_id 稳定、hostname 区分实例）
    return createHash("sha256").update(`${bootId}\n${hostname()}`).digest("hex");
  }
  throw new Error(
    "[agent-secrets] master key 派生源缺失（machine-id / IOPlatformUUID / MachineGuid / boot_id 均不可得）；" +
      "fail-closed：拒绝生成弱 key。请通过 options.machineId 显式提供。",
  );
}

async function deriveMasterKey(explicitMachineId?: string): Promise<Buffer> {
  const machineId = explicitMachineId ?? (await resolveMachineId());
  return Buffer.from(hkdfSync("sha256", Buffer.from(machineId, "utf8"), HKDF_SALT, HKDF_INFO, KEY_LEN));
}

// ─────────────────────────────────────────────────────────────────────────────
// FileSecretStore
// ─────────────────────────────────────────────────────────────────────────────

export interface FileSecretStoreOptions {
  /** 加密文件路径（缺省 ~/.zero/secrets.enc） */
  filePath?: string;
  /** 显式机器标识（容器等派生源缺失场景；测试注入用） */
  machineId?: string;
  /** 实现层变更回调（非契约）：set/delete 后触发，供 redactor reload 接线 */
  onChange?: () => void;
  /** 所有访问同一共享文件的写入方必须启用；锁遗留时拒绝写入。 */
  crossProcessLock?: boolean;
}

export class FileSecretStore implements SecretStore {
  private readonly filePath: string;
  private readonly onChange?: () => void;
  private readonly crossProcessLock: boolean;
  private masterKey: Buffer | null = null;
  /** 进程内写锁：串行化读改写，避免并发写互相覆盖 */
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: FileSecretStoreOptions = {}) {
    this.filePath = options.filePath ?? join(homedir(), ".zero", "secrets.enc");
    this.onChange = options.onChange;
    this.crossProcessLock = options.crossProcessLock ?? false;
    if (options.machineId !== undefined) {
      this.masterKey = Buffer.from(hkdfSync("sha256", Buffer.from(options.machineId, "utf8"), HKDF_SALT, HKDF_INFO, KEY_LEN));
    } else {
      // 惰性派生：构造不阻塞，首次读写时解析
      this.masterKey = null;
    }
  }

  private async ensureKey(): Promise<Buffer> {
    if (!this.masterKey) this.masterKey = await deriveMasterKey();
    return this.masterKey;
  }

  // ── 加解密 ──

  private encrypt(records: Record<string, StoredRecord>): Buffer {
    const key = this.masterKey!;
    const nonce = randomBytes(NONCE_LEN);
    const header = Buffer.concat([MAGIC, Buffer.from([VERSION])]);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    cipher.setAAD(header);
    const plaintext = Buffer.from(JSON.stringify(records), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([header, nonce, ciphertext, tag]);
  }

  private decrypt(blob: Buffer): Record<string, StoredRecord> {
    if (blob.length < MAGIC.length + 1 + NONCE_LEN + 16) throw new Error("secrets file truncated");
    const header = blob.subarray(0, MAGIC.length + 1);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("secrets file bad magic");
    if (header[MAGIC.length] !== VERSION) throw new Error(`secrets file unsupported version ${header[MAGIC.length]}`);
    const nonce = blob.subarray(MAGIC.length + 1, MAGIC.length + 1 + NONCE_LEN);
    const tag = blob.subarray(blob.length - 16);
    const ciphertext = blob.subarray(MAGIC.length + 1 + NONCE_LEN, blob.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", this.masterKey!, nonce, { authTagLength: 16 });
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed: unknown = JSON.parse(plaintext.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some(record => !record || typeof record !== "object" || typeof (record as StoredRecord).value !== "string" || typeof (record as StoredRecord).updatedAt !== "string")) throw new Error("secrets file has invalid records");
    return parsed as Record<string, StoredRecord>;
  }

  // ── 文件读写（串行化） ──

  /** 文件不存在/为空 → 空记录；解密失败（篡改/换机）→ 抛明确异常（不返回损坏数据） */
  private async loadRecords(): Promise<Record<string, StoredRecord>> {
    await this.ensureKey();
    let blob: Buffer;
    try {
      blob = await readFile(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    if (blob.length === 0) return {};
    try {
      return this.decrypt(blob);
    } catch (err) {
      throw new SecretStoreDecryptError(err);
    }
  }

  /** 原子写：tmp + rename + 0600；写前确保 key 已派生 */
  private async saveRecords(records: Record<string, StoredRecord>): Promise<void> {
    await this.ensureKey();
    const blob = this.encrypt(records);
    const dir = dirname(this.filePath);
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, blob, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.filePath);
  }

  /** 串行化读改写：所有变更操作排队执行 */
  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const locked = async (): Promise<T> => {
      if (!this.crossProcessLock) return op();
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const lock = `${this.filePath}.lock`;
      try { await mkdir(lock, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("[agent-secrets] shared secret store is locked; retry after the writer finishes");
        throw error;
      }
      try { return await op(); } finally { await rm(lock, { recursive: true, force: true }); }
    };
    const run = this.writeQueue.then(locked, locked);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ── SecretStore 契约 ──

  async get(ref: SecretRef): Promise<SecretRecord | null> {
    const records = await this.loadRecords();
    const rec = records[compositeKey(ref)];
    if (!rec) return null;
    return { ref, value: rec.value, updatedAt: rec.updatedAt, ...(rec.expiresAt ? { expiresAt: rec.expiresAt } : {}) };
  }

  async set(ref: SecretRef, value: string, expiresAt?: string): Promise<void> {
    if (ref.key.includes(":")) throw new Error(`[agent-secrets] key 不得包含 ":"（复合键分隔符）: ${ref.key}`);
    await this.enqueue(async () => {
      const records = await this.loadRecords();
      records[compositeKey(ref)] = { value, updatedAt: new Date().toISOString(), ...(expiresAt ? { expiresAt } : {}) };
      await this.saveRecords(records);
    });
    this.onChange?.();
  }

  /** Add a credential without replacing an existing value, under the write lock. */
  async setIfAbsent(ref: SecretRef, value: string): Promise<"created" | "identical" | "conflict"> {
    if (ref.key.includes(":")) throw new Error(`[agent-secrets] key 不得包含 ":"（复合键分隔符）: ${ref.key}`);
    const result = await this.enqueue(async () => {
      const records = await this.loadRecords();
      const key = compositeKey(ref);
      if (records[key]) return records[key].value === value ? "identical" as const : "conflict" as const;
      records[key] = { value, updatedAt: new Date().toISOString() };
      await this.saveRecords(records);
      return "created" as const;
    });
    if (result === "created") this.onChange?.();
    return result;
  }

  async delete(ref: SecretRef): Promise<boolean> {
    const existed = await this.enqueue(async () => {
      const records = await this.loadRecords();
      const key = compositeKey(ref);
      if (!(key in records)) return false;
      delete records[key];
      await this.saveRecords(records);
      return true;
    });
    this.onChange?.();
    return existed;
  }

  async list(scope: SecretScope, qualifier?: string): Promise<SecretRef[]> {
    const records = await this.loadRecords();
    const refs: SecretRef[] = [];
    const scopePrefix = `${scope}:`;
    for (const key of Object.keys(records)) {
      if (!key.startsWith(scopePrefix)) continue;
      const rest = key.slice(scopePrefix.length);
      const sep = rest.indexOf(":");
      if (sep >= 0) {
        // 带 qualifier 条目：qualifier 未传 = 返回该 scope 全部（含各 qualifier）
        const q = rest.slice(0, sep);
        if (qualifier !== undefined && q !== qualifier) continue;
        refs.push({ key: rest.slice(sep + 1), scope, qualifier: q });
      } else {
        // 无 qualifier 条目：指定 qualifier 过滤时不返回
        if (qualifier !== undefined) continue;
        refs.push({ key: rest, scope });
      }
    }
    return refs;
  }

  async refresh(_ref: SecretRef): Promise<null> {
    // 刷新职责在 connector（2.10）：connector 刷新成功后 set() 写回。
    return null;
  }
}
