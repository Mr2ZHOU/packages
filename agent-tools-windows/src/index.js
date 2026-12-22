import { windowsShellExecutor } from "./shell.js";
export { windowsShellExecutor } from "./shell.js";
export function createWindowsEnvironment(options) {
    return { id: options.id, platform: "windows", kind: "local", shell: options.shell ?? windowsShellExecutor, file: options.file, search: options.search };
}
export function normalizeWindowsPath(path) {
    return path.replace(/\//g, "\\");
}
//# sourceMappingURL=index.js.map