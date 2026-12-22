import { existsSync, readdirSync } from "node:fs";
import type { PlatformContext } from "../platform.js";

export interface PathAugmentorOptions {
  /** Extra PATH directories (absolute paths) to include */
  extraDirs?: string[];
  /** Auto-detect nvm / volta / bun / deno installation directories (default: true) */
  autoDetect?: boolean;
}

/**
 * Build an augmented PATH string by merging common tool directories with the base PATH.
 * Works for both Unix (Linux/WSL) and Windows platforms.
 */
export function buildAugmentedPath(
  baseEnv: NodeJS.ProcessEnv,
  platform: PlatformContext,
  opts: PathAugmentorOptions = {},
): string {
  const extra: string[] = [...(opts.extraDirs || [])];

  if (opts.autoDetect !== false) {
    if (platform.isLinux || platform.isWSL) {
      const home = baseEnv.HOME || "/root";
      extra.push(
        "/usr/local/nodejs/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
        `${home}/.local/bin`,
        `${home}/.bun/bin`,
      );
      // Auto-detect nvm
      const nvmDir = `${home}/.nvm/versions/node`;
      if (existsSync(nvmDir)) {
        try {
          for (const v of readdirSync(nvmDir)) {
            extra.push(`${nvmDir}/${v}/bin`);
          }
        } catch { /* ignore */ }
      }
      // Auto-detect volta
      const voltaDir = `${home}/.volta/bin`;
      if (existsSync(voltaDir)) extra.push(voltaDir);
    }

    if (platform.isWindows) {
      const localAppData = baseEnv.LOCALAPPDATA || "";
      const programFiles = baseEnv.PROGRAMFILES || "C:\\Program Files";
      extra.push(
        `${programFiles}\\nodejs`,
        `${localAppData}\\npm`,
      );
      // Auto-detect nvm-windows
      const nvmHome = baseEnv.NVM_HOME;
      if (nvmHome) extra.push(nvmHome);
      const nvmSymlink = baseEnv.NVM_SYMLINK;
      if (nvmSymlink) extra.push(nvmSymlink);
    }
  }

  const base = baseEnv.PATH || "";
  const merged = [...extra, ...base.split(platform.pathDelimiter)]
    .filter(Boolean)
    .filter((d, i, arr) => arr.indexOf(d) === i);
  return merged.join(platform.pathSep);
}
