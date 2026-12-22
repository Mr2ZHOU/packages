import type { ExecutionEnvironment, FileOps, SearchOps, ShellExecutor } from "@zero/agent-tools-core";
export { windowsShellExecutor } from "./shell.js";
export interface WindowsEnvironmentOptions {
    id: string;
    shell?: ShellExecutor;
    file: FileOps;
    search: SearchOps;
}
export declare function createWindowsEnvironment(options: WindowsEnvironmentOptions): ExecutionEnvironment;
export declare function normalizeWindowsPath(path: string): string;
//# sourceMappingURL=index.d.ts.map