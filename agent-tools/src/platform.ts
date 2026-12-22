import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { execSync } from "node:child_process";

export type ZeroRuntime = "windows" | "wsl" | "linux";

// ========== Git Bash ==========

/**
 * Windows Git Bash (bash.exe)
 * :  GIT_BASH_PATH >  >  where git  > null
 */
export function findGitBash(): string | null {
  if (process.env.GIT_BASH_PATH) {
    const p = process.env.GIT_BASH_PATH;
    if (existsSync(p)) return p;
  }
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    join(process.env.USERPROFILE || "C:\\Users\\Default", "scoop", "apps", "git", "current", "bin", "bash.exe"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  try {
    const gitPath = execSync("where git 2>nul", { encoding: "utf8", timeout: 5000 })
      .split("\n")[0]?.trim();
    if (gitPath) {
      const bashPath = join(dirname(dirname(gitPath)), "bin", "bash.exe");
      if (existsSync(bashPath)) return bashPath;
    }
  } catch { /* ignore */ }
  return null;
}

let _gitBashPath: string | null | undefined;

export function getGitBashPath(): string | null {
  if (_gitBashPath === undefined) {
    _gitBashPath = findGitBash();
  }
  return _gitBashPath;
}

export interface PlatformContext {
  runtime: ZeroRuntime;
  isWindows: boolean;
  isWSL: boolean;
  isLinux: boolean;
  shellBin: string;
  shellArgs(command: string): string[];
  pathSep: ";" | ":";
  pathDelimiter: RegExp;
  executableExtensions: readonly string[];
}

let cached: PlatformContext | null = null;
let runtimeOverride: ZeroRuntime | null = null;

/**  */
export function _setRuntimeOverrideForTest(runtime: ZeroRuntime | null): void {
  runtimeOverride = runtime;
  cached = null;
}

export function invalidatePlatformCache(): void {
  cached = null;
}

function detectAutoRuntime(): ZeroRuntime {
  if (process.platform === "win32") return "windows";
  try {
    const v = readFileSync("/proc/version", "utf8").toLowerCase();
    if (v.includes("microsoft") || v.includes("wsl")) return "wsl";
  } catch {
    /* not linux */
  }
  return "linux";
}

export function resolveRuntime(envValue?: string): ZeroRuntime {
  if (runtimeOverride) return runtimeOverride;
  const raw = (envValue ?? process.env.ZERO_RUNTIME ?? "auto").trim().toLowerCase();
  if (raw === "windows" || raw === "wsl" || raw === "linux") return raw;
  return detectAutoRuntime();
}

function buildContext(runtime: ZeroRuntime): PlatformContext {
  const isWindows = runtime === "windows";
  const isWSL = runtime === "wsl";
  const isLinux = runtime === "linux" || isWSL;

  if (isWindows) {
    return {
      runtime,
      isWindows: true,
      isWSL: false,
      isLinux: false,
      shellBin: "powershell.exe",
      shellArgs: (command) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      pathSep: ";",
      pathDelimiter: /[;]/,
      executableExtensions: [".exe", ".cmd", ".bat", ""],
    };
  }

  return {
    runtime,
    isWindows: false,
    isWSL,
    isLinux,
    shellBin: "/bin/bash",
    shellArgs: (command) => ["-c", command],
    pathSep: ":",
    pathDelimiter: /[:]/,
    executableExtensions: [""],
  };
}

export function getPlatform(): PlatformContext {
  if (!cached) {
    cached = buildContext(resolveRuntime());
  }
  return cached;
}

/**
 * Normalize path separators for the current platform.
 * Windows: / -> \  (UNC \\ prefix and C: drive letter are naturally preserved)
 * Linux/WSL: \ -> /
 */
export function normalizePath(input: string): string {
  const platform = getPlatform();
  if (platform.isWindows) {
    const normalized = input.replace(/\//g, "\\");
    // Repair single-leading-backslash/slash WSL UNC paths (e.g. "\wsl.localhost\Ubuntu\..." or "/wsl.localhost/..." -> "\\wsl.localhost\...")
    if (/^\\(wsl\.localhost|wsl\$)(?:\\|$)/i.test(normalized)) {
      return `\\${normalized}`;
    }
    return normalized;
  }
  return input.replace(/\\/g, "/");
}

/** Returns true when a Windows path is a bare UNC server root without a share name (e.g. "\\\\wsl.localhost"). */
export function isBareUncServerRoot(input: string): boolean {
  return /^\\\\[^\\]+\\?$/.test(input.trim());
}


/**
 * Translate paths for WSL compatibility.
 * WSL: C:\\Users\\foo <-> /mnt/c/Users/foo
 * Non-WSL: delegates to normalizePath()
 */
export function translatePath(input: string): string {
  const platform = getPlatform();

  if (platform.isWSL) {
    // Windows -> WSL:  C:\\Users\\foo -> /mnt/c/Users/foo
    const winMatch = input.match(/^([A-Za-z]):[\\\/](.*)/);
    if (winMatch) {
      const drive = winMatch[1].toLowerCase();
      const rest = winMatch[2].replace(/\\/g, "/");
      return `/mnt/${drive}/${rest}`;
    }
    // WSL -> Windows (for display):  /mnt/c/Users/foo -> C:\\Users\\foo
    const wslMatch = input.match(/^\/mnt\/([a-z])\/(.*)/);
    if (wslMatch) {
      const drive = wslMatch[1].toUpperCase();
      const rest = wslMatch[2].replace(/\//g, "\\");
      return `${drive}:\\${rest}`;
    }
  }

  return normalizePath(input);
}

export type ShellType = "powershell" | "cmd" | "bash";

export function getShellType(): ShellType {
  const platform = getPlatform();
  if (platform.isWindows) return "powershell";
  return "bash";
}

let cachedProjectRoot: string | null | undefined;

export function resolveProjectRoot(): string {
  if (cachedProjectRoot !== undefined) {
    return cachedProjectRoot ?? process.cwd();
  }

  // Check ZERO_WORKSPACE_ROOTS_PATH for workspace roots (cross-drive safe)
  const rootsPath = process.env.ZERO_WORKSPACE_ROOTS_PATH;
  if (rootsPath && existsSync(rootsPath)) {
    try {
      const rootsConfig = JSON.parse(readFileSync(rootsPath, "utf8"));
      if (Array.isArray(rootsConfig.roots)) {
        for (const root of rootsConfig.roots) {
          if (root.path && existsSync(join(root.path, "node_modules", ".bin"))) {
            cachedProjectRoot = root.path;
            return root.path;
          }
        }
      }
    } catch {}
  }

  let dir = process.cwd();
  let fallbackRoot: string | null = null;
  for (let i = 0; i < 20; i++) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (pkg.workspaces) {
          if (existsSync(join(dir, "node_modules", ".bin"))) {
            cachedProjectRoot = dir;
            return dir;
          }
          fallbackRoot = dir;
        }
      } catch {}
    }
    if (existsSync(join(dir, ".git"))) {
      cachedProjectRoot = dir;
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (fallbackRoot !== null) {
    cachedProjectRoot = fallbackRoot;
    return fallbackRoot;
  }
  cachedProjectRoot = null;
  return process.cwd();
}

export function _resetProjectRootCache(): void {
  cachedProjectRoot = undefined;
}
