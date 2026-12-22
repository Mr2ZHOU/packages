/**
 * secrets-import — 明文凭据迁移命令（agent-secrets-impl 任务 5.1/5.2）。
 *
 * 扫描配置文件中的明文凭据（SkillAuthEntry.value secret:true / 旧 embedding.apiKey）
 * → 写入 FileSecretStore（ref 按 keyRef 三族命名规范生成）→ 输出明文位置清单。
 * 幂等：同一 ref 重复执行按覆盖处理，不产生重复条目。
 *
 * 用法（node 直接运行）：
 *   node dist/import-cli.js --config <skill目录或yaml路径> [--store <secrets.enc路径>] [--dry-run]
 */

import { readFile, readdir, stat } from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import { homedir } from "node:os";
import { FileSecretStore } from "./file-store.js";
import type { SecretRef } from "./index.js";

export interface PlaintextFinding {
  /** 明文所在文件 */
  file: string;
  /** 明文所在行号（1-based） */
  line: number;
  /** 生成的 store 引用名 */
  ref: string;
  /** 建议的 scope */
  scope: "global";
  /** 是否已写入 store（dry-run 时为 false） */
  imported: boolean;
}

export interface ImportResult {
  findings: PlaintextFinding[];
  imported: number;
  skipped: number;
}

/** auth.json 中 secret:true 的条目 → ref 命名：tool.<skill-id>.<key> */
export function skillAuthRef(skillId: string, key: string): string {
  return `tool.${skillId}.${key}`;
}

/** 旧 embedding apiKey → ref 命名：model.embedding.key */
export const EMBEDDING_KEY_REF = "model.embedding.key";

/**
 * 扫描 skill 目录（含 auth.json）或任意配置文件，提取明文凭据。
 * skill 目录布局：<root>/<skill-id>/auth.json，条目 { key, value, secret }。
 */
export async function scanSkillAuthDirs(root: string): Promise<Array<{ skillId: string; key: string; value: string; file: string; line: number }>> {
  const findings: Array<{ skillId: string; key: string; value: string; file: string; line: number }> = [];
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return findings;
  }
  for (const entry of entries) {
    const authPath = join(root, entry, "auth.json");
    let raw: string;
    try {
      raw = await readFile(authPath, "utf8");
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as { key?: unknown; value?: unknown; secret?: unknown };
      if (rec.secret !== true || typeof rec.value !== "string" || rec.value.length === 0) continue;
      // 行号：在原文中定位该 value 首次出现处
      const idx = raw.indexOf(JSON.stringify(rec.value));
      const line = idx >= 0 ? raw.slice(0, idx).split("\n").length : 1;
      findings.push({ skillId: entry, key: String(rec.key ?? "key"), value: rec.value, file: authPath, line });
    }
  }
  return findings;
}

/** 扫描 ide-config.yaml 中旧明文 embedding.apiKey（yaml 简易行解析） */
export async function scanIdeConfigEmbeddingKey(configPath: string): Promise<Array<{ value: string; file: string; line: number }>> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    return [];
  }
  const findings: Array<{ value: string; file: string; line: number }> = [];
  const lines = raw.split("\n");
  let inEmbedding = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*embedding:\s*$/.test(line)) inEmbedding = true;
    else if (/^\S/.test(line)) inEmbedding = false;
    if (inEmbedding) {
      const m = line.match(/^\s*apiKey:\s*(\S+)\s*$/);
      if (m && m[1] && m[1] !== '""' && m[1] !== "''") {
        findings.push({ value: m[1].replace(/^["']|["']$/g, ""), file: configPath, line: i + 1 });
      }
    }
  }
  return findings;
}

/** 执行迁移：扫描 → 写 store → 返回清单 */
export async function importPlaintextSecrets(options: {
  skillRoots?: string[];
  ideConfigPath?: string;
  storePath?: string;
  machineId?: string;
  dryRun?: boolean;
}): Promise<ImportResult> {
  const findings: PlaintextFinding[] = [];
  const store = options.dryRun
    ? null
    : new FileSecretStore({
        ...(options.storePath ? { filePath: options.storePath } : {}),
        ...(options.machineId ? { machineId: options.machineId } : {}),
      });

  for (const root of options.skillRoots ?? []) {
    for (const f of await scanSkillAuthDirs(root)) {
      findings.push({
        file: f.file,
        line: f.line,
        ref: skillAuthRef(f.skillId, f.key),
        scope: "global",
        imported: false,
      });
      if (store) {
        const ref: SecretRef = { key: skillAuthRef(f.skillId, f.key), scope: "global" };
        await store.set(ref, f.value);
      }
    }
  }

  if (options.ideConfigPath) {
    for (const f of await scanIdeConfigEmbeddingKey(options.ideConfigPath)) {
      findings.push({ file: f.file, line: f.line, ref: EMBEDDING_KEY_REF, scope: "global", imported: false });
      if (store) await store.set({ key: EMBEDDING_KEY_REF, scope: "global" }, f.value);
    }
  }

  if (store) for (const f of findings) f.imported = true;
  const imported = findings.filter((f) => f.imported).length;
  return { findings, imported, skipped: findings.length - imported };
}

/** CLI 入口（node dist/import-cli.js ...） */
export async function main(argv: string[]): Promise<void> {
  const args = argv.slice(2);
  const getOpt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dryRun = args.includes("--dry-run");
  const skillRoots: string[] = [];
  const skillRootOpt = getOpt("--skills");
  if (skillRootOpt) skillRoots.push(skillRootOpt);
  const ideConfigPath = getOpt("--config");
  const storePath = getOpt("--store") ?? join(homedir(), ".zero", "secrets.enc");

  if (skillRoots.length === 0 && !ideConfigPath) {
    console.error("用法：node dist/import-cli.js --skills <skill目录> [--config <ide-config.yaml>] [--store <路径>] [--dry-run]");
    process.exitCode = 1;
    return;
  }

  const result = await importPlaintextSecrets({ skillRoots, ideConfigPath, storePath, dryRun });
  console.log(`扫描到 ${result.findings.length} 处明文凭据${dryRun ? "（dry-run，未写入）" : `，已写入 ${storePath}`}`);
  for (const f of result.findings) {
    console.log(`  ${f.file}:${f.line}  →  ${f.ref}`);
  }
  if (result.findings.length > 0 && !dryRun) {
    console.log("\n请手工清理以上位置的明文（value/apiKey 字段），配置改用 secretRef/keyRef 引用：");
    console.log(`  SkillAuthEntry: { key, secret: true, secretRef: "<上表 ref>" }`);
    console.log(`  embedding: { keyRef: "${EMBEDDING_KEY_REF}", ... }`);
  }
}

if (process.argv[1] && basename(process.argv[1]) === "import-cli.js" && dirname(process.argv[1]).endsWith("dist")) {
  await main(process.argv);
}
