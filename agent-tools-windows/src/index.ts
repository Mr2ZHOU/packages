import type { ExecutionEnvironment, FileOps, SearchOps, ShellExecutor } from "@zero/agent-tools-core";
import { windowsShellExecutor } from "./shell.js";

export {
  windowsShellExecutor,
  createWindowsShellExecutor,
  killAllWindowsShellProcesses,
  killWindowsProcessTree,
  type WindowsShellExecutorDeps,
} from "./shell.js";

export interface WindowsEnvironmentOptions {
  id: string;
  shell?: ShellExecutor;
  file: FileOps;
  search: SearchOps;
}

export function createWindowsEnvironment(options: WindowsEnvironmentOptions): ExecutionEnvironment {
  return { id: options.id, platform: "windows", kind: "local", shell: options.shell ?? windowsShellExecutor, file: options.file, search: options.search };
}

export function normalizeWindowsPath(path: string): string {
  return path.replace(/\//g, "\\");
}

export { WindowsProcessManager } from "./process-manager.js";
