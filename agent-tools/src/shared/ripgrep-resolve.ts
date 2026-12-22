import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getPlatform } from "../platform.js";

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

let cachedRgPath: string | null | undefined;

/**
 * Synchronous fast path: returns the cached ripgrep path.
 * - `undefined` if not yet resolved (call `resolveRipgrepBinary()` to populate)
 * - `null` if resolved but ripgrep was not found
 * - `string` if resolved and found
 */
export function getCachedRipgrepPath(): string | null | undefined {
  return cachedRgPath;
}

function platformSubdir(): string {
  const platform = process.platform;
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;
  return `${platform}-${arch}`;
}

function rgExeName(): string {
  return getPlatform().isWindows ? "rg.exe" : "rg";
}

/** 在 ~/.cursor-server/bin 下递归找 rg（无 bash/find） */
function findRgUnderCursorServer(base: string, depth = 0): string | null {
  if (depth > 4 || !existsSync(base)) return null;
  const rgName = rgExeName();
  try {
    const entries = readdirSync(base, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(base, ent.name);
      if (ent.isFile() && ent.name === rgName) return full;
      if (ent.isDirectory()) {
        const found = findRgUnderCursorServer(full, depth + 1);
        if (found) return found;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function isInsideAsar(p: string): boolean {
  return /\.asar[\\/]/i.test(p) && !/\.asar\.unpacked[\\/]/i.test(p);
}

function unwrapAsarPath(p: string): string {
  return p.replace(/\.asar([\\/])/i, ".asar.unpacked$1");
}

function tryStatFile(p: string): string | null {
  const candidate = isInsideAsar(p) ? unwrapAsarPath(p) : p;
  if (isInsideAsar(candidate)) return null;
  try {
    const st = statSync(candidate);
    if (st.isFile()) return candidate;
  } catch {
    /* ignore */
  }
  return null;
}

async function tryPathCommand(cmd: string): Promise<string | null> {
  try {
    await execFileAsync(cmd, ["--version"], { timeout: 5000 });
    return cmd;
  } catch {
    return null;
  }
}

/** Windows `where.exe rg` → absolute path（Electron PATH 常不含 Cursor 的 rg） */
async function tryWhereRg(): Promise<string | null> {
  if (!getPlatform().isWindows) return null;
  try {
    const { stdout } = await execFileAsync("where.exe", ["rg"], { timeout: 5000 });
    const first = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    return first ? tryStatFile(first) : null;
  } catch {
    return null;
  }
}

/** 捆绑的 @vscode/ripgrep（含平台 optionalDependencies） */
async function tryBundledVscodeRipgrep(): Promise<string | null> {
  try {
    const mod = (await import("@vscode/ripgrep")) as { rgPath?: string };
    if (mod.rgPath) {
      const hit = tryStatFile(mod.rgPath);
      if (hit) return hit;
    }
  } catch {
    /* ignore */
  }

  // CJS / 解析失败时：直接拼 platform package
  try {
    const arch = process.env.npm_config_arch || process.arch;
    const binaryName = rgExeName();
    const platformPkg = `@vscode/ripgrep-${process.platform}-${arch}`;
    const resolved = requireFromHere.resolve(`${platformPkg}/bin/${binaryName}`);
    return tryStatFile(resolved);
  } catch {
    return null;
  }
}

function collectInstallCandidates(rgName: string): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates: string[] = [];

  if (home) {
    const cursorBin = path.join(home, ".cursor-server", "bin");
    const found = findRgUnderCursorServer(cursorBin);
    if (found) candidates.push(found);
    candidates.push(path.join(home, ".cursor-server", "bin", rgName));
  }

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const appRoots = [
    resourcesPath ? path.join(resourcesPath, "app.asar.unpacked") : undefined,
    process.env.VSCODE_AGENT_FOLDER,
    process.env.CURSOR_AGENT_FOLDER,
    process.env.VSCODE_CWD,
  ].filter(Boolean) as string[];

  // Cursor / VS Code 桌面安装布局（Windows 常见）
  if (localAppData) {
    appRoots.push(
      path.join(localAppData, "Programs", "cursor", "resources", "app"),
      path.join(localAppData, "Programs", "Cursor", "resources", "app"),
    );
  }
  // 开发机上常见自定义安装盘（如 D:\cursor）
  for (const root of ["C:\\cursor", "D:\\cursor", "E:\\cursor"]) {
    appRoots.push(path.join(root, "resources", "app"));
  }

  for (const root of appRoots) {
    candidates.push(path.join(root, "node_modules", "@vscode", "ripgrep", "bin", rgName));
    candidates.push(
      path.join(root, "node_modules", "@vscode", "ripgrep-universal", "bin", platformSubdir(), rgName),
    );
    // 新版 @vscode/ripgrep 平台分包
    candidates.push(
      path.join(
        root,
        "node_modules",
        `@vscode/ripgrep-${process.platform}-${process.arch}`,
        "bin",
        rgName,
      ),
    );
  }

  // 相对本包 / 进程 cwd 的 node_modules
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgRoots = [
      path.resolve(here, "../../.."), // packages/agent-tools
      path.resolve(here, "../../../../.."), // repo root (hoisted)
      process.cwd(),
    ];
    for (const root of pkgRoots) {
      candidates.push(path.join(root, "node_modules", "@vscode", "ripgrep", "bin", rgName));
      candidates.push(
        path.join(
          root,
          "node_modules",
          `@vscode/ripgrep-${process.platform}-${process.arch}`,
          "bin",
          rgName,
        ),
      );
    }
  } catch {
    /* ignore */
  }

  return candidates;
}

/**
 * 解析 ripgrep 可执行路径。不使用 bash/find。
 * 顺序：捆绑 @vscode/ripgrep → PATH → where → cursor-server / IDE 安装树。
 */
export async function resolveRipgrepBinary(): Promise<string | null> {
  if (cachedRgPath !== undefined) return cachedRgPath;

  const bundled = await tryBundledVscodeRipgrep();
  if (bundled) {
    cachedRgPath = bundled;
    return cachedRgPath;
  }

  const fromPath = (await tryPathCommand("rg")) || (await tryPathCommand(rgExeName()));
  if (fromPath) {
    cachedRgPath = fromPath;
    return cachedRgPath;
  }

  const fromWhere = await tryWhereRg();
  if (fromWhere) {
    cachedRgPath = fromWhere;
    return cachedRgPath;
  }

  for (const c of collectInstallCandidates(rgExeName())) {
    const hit = tryStatFile(c);
    if (hit) {
      cachedRgPath = hit;
      return cachedRgPath;
    }
  }

  cachedRgPath = null;
  return cachedRgPath;
}

export function _resetRipgrepCache(): void {
  cachedRgPath = undefined;
}
