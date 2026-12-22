import { homedir, tmpdir } from "node:os";
import { posix, win32 } from "node:path";

export interface DetachAppCwdOptions {
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  execPath?: string;
  cwd?: () => string;
  chdir?: (dir: string) => void;
  fallbackDirs?: () => string[];
}

function isInsideDir(
  pathApi: typeof win32 | typeof posix,
  targetPath: string,
  parentDir: string,
  caseInsensitive: boolean,
): boolean {
  const normTarget = caseInsensitive ? pathApi.resolve(targetPath).toLowerCase() : pathApi.resolve(targetPath);
  const normParent = caseInsensitive ? pathApi.resolve(parentDir).toLowerCase() : pathApi.resolve(parentDir);
  const rel = pathApi.relative(normParent, normTarget);
  return rel === "" || (!rel.startsWith("..") && !pathApi.isAbsolute(rel));
}

/**
 * Detaches a packaged Windows desktop app from its installation/release directory
 * so child processes (cmd.exe, powershell.exe, wsl.exe/wslhost.exe) never inherit
 * a directory handle that blocks deleting or upgrading the release folder.
 */
export function detachFromAppInstallDir(options: DetachAppCwdOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || !options.isPackaged) return null;

  const pathApi = platform === "win32" ? win32 : posix;
  const execPath = options.execPath ?? process.execPath;
  const cwdFn = options.cwd ?? (() => process.cwd());
  const chdirFn = options.chdir ?? ((dir: string) => process.chdir(dir));
  const fallbackDirs = options.fallbackDirs ?? (() => [homedir(), tmpdir()]);

  let currentDir: string;
  try {
    currentDir = cwdFn();
  } catch {
    return null;
  }

  const execDir = pathApi.dirname(execPath);
  if (!isInsideDir(pathApi, currentDir, execDir, true)) return null;

  for (const candidate of fallbackDirs()) {
    if (!candidate || isInsideDir(pathApi, candidate, execDir, true)) continue;
    try {
      chdirFn(candidate);
      return candidate;
    } catch {
      // Try next fallback directory.
    }
  }
  return null;
}
