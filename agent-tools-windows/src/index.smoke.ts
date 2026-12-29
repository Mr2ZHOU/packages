import { createWindowsEnvironment, normalizeWindowsPath } from "./index.js";
const noop = { run: async () => ({ success: true, output: "", exitCode: 0, signal: null, timedOut: false, idleTimedOut: false, progressFooter: "" }), runScript: async () => ({ success: true, output: "", exitCode: 0, signal: null, timedOut: false, idleTimedOut: false, progressFooter: "" }), kind: "powershell" as const };
const ops = { readFile: async () => ({ content: "", size: 0, lines: 0, encoding: "utf-8", truncated: false }), writeFile: async () => ({ path: "", bytes: 0 }), editFile: async () => ({ path: "", replacements: 0 }), listDir: async () => ({ path: "", entries: [] }) };
const search = { grep: async () => ({ matches: [], total: 0, offset: 0, hasMore: false, truncated: false, engine: "local" as const }), glob: async () => ({ files: [], total: 0, offset: 0, hasMore: false, truncated: false, engine: "local" as const }) };
if (createWindowsEnvironment({ id: "win", shell: noop, file: ops, search }).platform !== "windows") throw new Error("windows environment mismatch");
if (normalizeWindowsPath("C:/work/file.ts") !== "C:\\work\\file.ts") throw new Error("windows path mismatch");
if (process.platform === "win32") {
	const result = await (await import("./shell.js")).windowsShellExecutor.run("Write-Output windows-ok", 15000, 10000);
	if (!result.success || !result.output.includes("windows-ok")) throw new Error(`windows shell execution failed: ${result.output}`);
}
