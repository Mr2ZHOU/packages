import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "dist",
  "build",
  "out",
  ".next",
  "coverage",
  ".cache",
  "vendor",
]);

let customSkipDirs: Set<string> | null = null;

/** Customize the set of directories to skip during fallback search. Merges with DEFAULT_SKIP_DIRS. */
export function setSkipDirs(dirs: string[]): void {
  customSkipDirs = new Set([...DEFAULT_SKIP_DIRS, ...dirs]);
}

function getSkipDirs(): Set<string> {
  return customSkipDirs ?? DEFAULT_SKIP_DIRS;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** 极简 glob：支持 *.ts、*.{ts,tsx}、** 斜杠 *.ts、以及 * 与 ? 通配 */
export function matchGlobPath(relPath: string, pattern: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const name = path.basename(normalized);
  const pat = pattern.replace(/\\/g, "/");

  // *.{ts,tsx}
  const braceExt = pat.match(/^(?:\*\*\/)?\*\.\{([^}]+)\}$/);
  if (braceExt) {
    const exts = braceExt[1]!.split(",").map((s) => `.${s.trim()}`);
    return exts.some((ext) => name.endsWith(ext));
  }
  // **/*.ts or *.ts
  const starExt = pat.match(/^(?:\*\*\/)?\*(\.[^*./]+)$/);
  if (starExt) {
    return name.endsWith(starExt[1]!);
  }

  const escape = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const reSrc =
    "^" +
    escape(pat)
      .replace(/\\\*\\\*/g, "@@@")
      .replace(/\\\*/g, "[^/]*")
      .replace(/\\\?/g, "[^/]")
      .replace(/@@@/g, ".*") +
    "$";
  try {
    return new RegExp(reSrc, "i").test(normalized) || new RegExp(reSrc, "i").test(name);
  } catch {
    return normalized.includes(pat.replace(/\*/g, ""));
  }
}

async function walkFiles(
  root: string,
  opts: { glob?: string; maxFiles: number },
): Promise<string[]> {
  const out: string[] = [];
  if (!existsSync(root)) return out;

  const stack: string[] = [root];
  while (stack.length > 0 && out.length < opts.maxFiles) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.length >= opts.maxFiles) break;
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (getSkipDirs().has(ent.name)) continue;
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const rel = path.relative(root, full).replace(/\\/g, "/");
      if (opts.glob && !matchGlobPath(rel, opts.glob) && !matchGlobPath(ent.name, opts.glob)) {
        continue;
      }
      out.push(full);
    }
  }
  return out;
}

export async function fallbackGlob(
  pattern: string,
  searchPath: string,
  maxFiles: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const st = await stat(searchPath).catch(() => null);
  if (!st) return { files: [], truncated: false };
  if (st.isFile()) {
    const name = path.basename(searchPath);
    const ok = matchGlobPath(name, pattern) || matchGlobPath(searchPath.replace(/\\/g, "/"), pattern);
    return { files: ok ? [searchPath] : [], truncated: false };
  }
  const files = await walkFiles(searchPath, { glob: pattern, maxFiles: maxFiles + 1 });
  const truncated = files.length > maxFiles;
  return { files: files.slice(0, maxFiles), truncated };
}

export async function fallbackGrep(opts: {
  pattern: string;
  path: string;
  glob?: string;
  caseInsensitive?: boolean;
  context?: number;
  literal?: boolean;
  maxMatches: number;
}): Promise<{ matches: string[]; truncated: boolean; error?: string }> {
  let re: RegExp | null = null;
  const literal = opts.literal === true;
  if (!literal) {
    try {
      re = new RegExp(opts.pattern, opts.caseInsensitive ? "i" : undefined);
    } catch (e) {
      return {
        matches: [],
        truncated: false,
        error: e instanceof Error ? e.message : "invalid regex",
      };
    }
  }

  const st = await stat(opts.path).catch(() => null);
  if (!st) return { matches: [], truncated: false, error: `path not found: ${opts.path}` };

  const files = st.isFile()
    ? [opts.path]
    : (await walkFiles(opts.path, { glob: opts.glob, maxFiles: 5000 })).slice(0, 2000);

  const matches: string[] = [];
  let truncated = false;
  const ctx = Math.max(0, Math.min(opts.context ?? 0, 5));

  for (const file of files) {
    if (matches.length >= opts.maxMatches) {
      truncated = true;
      break;
    }
    let content: string;
    try {
      const info = await stat(file);
      if (info.size > MAX_FILE_BYTES) continue;
      content = await readFile(file, "utf-8");
      if (content.includes("\0")) continue; // binary
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (matches.length >= opts.maxMatches) {
        truncated = true;
        break;
      }
      const line = lines[i] ?? "";
      const isMatch = literal
        ? (opts.caseInsensitive
            ? line.toLowerCase().includes(opts.pattern.toLowerCase())
            : line.includes(opts.pattern))
        : re!.test(line);
      if (!isMatch) continue;
      if (ctx > 0) {
        const from = Math.max(0, i - ctx);
        const to = Math.min(lines.length - 1, i + ctx);
        for (let j = from; j <= to; j++) {
          matches.push(`${file}:${j + 1}:${lines[j] ?? ""}`);
        }
      } else {
        matches.push(`${file}:${i + 1}:${line}`);
      }
    }
  }

  return { matches, truncated };
}
