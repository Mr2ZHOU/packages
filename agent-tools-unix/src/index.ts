import type { ExecutionEnvironment, FileOps, SearchOps, ShellExecutor } from "@zero/agent-tools-core";
import { unixShellExecutor } from "./shell.js";

export { unixShellExecutor, killAllUnixShellProcesses } from "./shell.js";

export interface UnixEnvironmentOptions {
  id: string;
  kind?: "local" | "proxy" | "ssh";
  shell?: ShellExecutor;
  file: FileOps;
  search: SearchOps;
}

export function createUnixEnvironment(options: UnixEnvironmentOptions): ExecutionEnvironment {
  return { id: options.id, platform: "unix", kind: options.kind ?? "local", shell: options.shell ?? unixShellExecutor, file: options.file, search: options.search };
}

export function createRemoteUnixEnvironment(options: Omit<UnixEnvironmentOptions, "kind">): ExecutionEnvironment {
  return createUnixEnvironment({ ...options, kind: "ssh" });
}

export function normalizeUnixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

export { UnixProcessManager } from "./process-manager.js";
