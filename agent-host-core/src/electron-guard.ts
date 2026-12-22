/**
 * Electron 依赖隔离检查（host-dual-mode tasks 2.3）。
 *
 * 断言 agent-host-core 及其源文件无任何 electron import——
 * Electron 专属能力只允许出现在本机后端装配（2.13b electron-host）。
 * 运行：node dist/electron-guard.js（构建后，退出码非 0 = 违规）。
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(pkgRoot, "src");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}

const violations: string[] = [];
for (const file of walk(srcDir)) {
  const content = readFileSync(file, "utf8");
  // 仅匹配真实 import/require 语句（注释提及 electron 不算违规）
  if (/^\s*(import\s+[^;]*|const\s+[^=]*=\s*require\([^)]*\))[^;]*from\s*["']electron["']/.test(content) ||
      /require\(["']electron["']\)/.test(content) ||
      /import\(["']electron["']\)/.test(content)) {
    violations.push(file);
  }
}

if (violations.length > 0) {
  console.error("electron import violation in agent-host-core:");
  for (const v of violations) console.error("  -", v);
  process.exit(1);
}
console.log("electron-guard ok: no electron import in agent-host-core");
