/**
 * Tool enhancements smoke tests
 * Run: npx tsx packages/agent-tools/src/tool-enhancements.smoke.ts
 */
import {
  normalizePath,
  _setRuntimeOverrideForTest,
  invalidatePlatformCache,
} from "./platform.js";
import { createFileTools } from "./tools/file.js";
import { createSearchTools } from "./tools/search.js";
import { BuiltinProvider } from "./providers/builtin.js";
import { existsSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

// === 7.7: normalizePath converts separators ===
function testNormalizePath(): void {
  _setRuntimeOverrideForTest("windows");
  invalidatePlatformCache();
  assert(normalizePath("a/b/c") === "a\\b\\c", "windows: / -> \\");
  assert(normalizePath("C:/Users/foo") === "C:\\Users\\foo", "windows: drive letter");

  _setRuntimeOverrideForTest("linux");
  invalidatePlatformCache();
  assert(normalizePath("a\\b\\c") === "a/b/c", "linux: \\ -> /");

  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

// === 7.9: BuiltinProvider does not register file_search ===
function testBuiltinNoFileSearch(): void {
  const provider = new BuiltinProvider({});
  assert(!provider.hasTool("file_search"), "builtin must not have file_search");
  const descriptors = provider.list();
  const names = descriptors.map((d) => d.name);
  assert(!names.includes("file_search"), "file_search not in descriptor list");
  assert(names.includes("grep"), "grep is registered");
  assert(names.includes("glob"), "glob is registered");
}

// === 7.4: list_directory returns modifiedTime and isSymlink ===
async function testListDirectory(): Promise<void> {
  const tmpBase = join(tmpdir(), "zero-smoke-" + Date.now());
  mkdirSync(join(tmpBase, "subdir"), { recursive: true });
  writeFileSync(join(tmpBase, "test.txt"), "hello");

  const tools = createFileTools();
  const listDir = tools.find((t) => t.definition.name === "list_directory")!;
  const result = await listDir.execute({ path: tmpBase });
  assert(result.success, "list_directory succeeded");
  const entries = (result.data as { entries: any[] }).entries;
  const txtEntry = entries.find((e: any) => e.name === "test.txt");
  assert(txtEntry, "test.txt found");
  assert(typeof txtEntry.modifiedTime === "string", "modifiedTime is string");
  assert(typeof txtEntry.isSymlink === "boolean", "isSymlink is boolean");
  assert(typeof txtEntry.permissions === "string", "permissions is string");

  try { unlinkSync(join(tmpBase, "test.txt")); } catch {}
}

// === 7.5: file_read with encoding: "auto" detects UTF-8 ===
async function testFileReadEncoding(): Promise<void> {
  const tmpFile = join(tmpdir(), "zero-smoke-enc-" + Date.now() + ".txt");
  writeFileSync(tmpFile, "hello world", "utf8");

  const tools = createFileTools();
  const fileRead = tools.find((t) => t.definition.name === "file_read")!;
  const result = await fileRead.execute({ path: tmpFile, encoding: "auto" });
  assert(result.success, "file_read succeeded");
  const data = result.data as { content: string; encoding: string };
  assert(data.encoding === "utf-8", "encoding detected as utf-8");
  assert(data.content === "hello world", "content matches");

  try { unlinkSync(tmpFile); } catch {}
}

// === 7.6: file_edit with create_if_missing: true creates new file ===
async function testFileEditCreateIfMissing(): Promise<void> {
  const tmpFile = join(tmpdir(), "zero-smoke-edit-" + Date.now() + ".txt");
  assert(!existsSync(tmpFile), "file does not exist before");

  const tools = createFileTools();
  const fileEdit = tools.find((t) => t.definition.name === "file_edit")!;
  const result = await fileEdit.execute({
    path: tmpFile,
    old_string: "",
    new_string: "created content",
    create_if_missing: true,
  });
  assert(result.success, "file_edit create_if_missing succeeded");
  assert(existsSync(tmpFile), "file was created");
  const data = result.data as { created: boolean };
  assert(data.created === true, "created flag is true");

  try { unlinkSync(tmpFile); } catch {}
}

// === 7.2 & 7.3: grep with literal: true ===
async function testGrepLiteral(): Promise<void> {
  const tmpDir = join(tmpdir(), "zero-smoke-grep-" + Date.now());
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(join(tmpDir, "test.txt"), "line with (parens) and [brackets]");

  const tools = createSearchTools();
  const grep = tools.find((t) => t.definition.name === "grep")!;

  const result = await grep.execute({
    pattern: "(parens)",
    path: tmpDir,
    literal: true,
  });
  assert(result.success, "grep literal succeeded");
  const data = result.data as { matches: string[]; engine: string };
  assert(data.matches.length > 0, "grep literal found matches");
  assert(data.matches[0].includes("(parens)"), "match contains literal pattern");

  try { unlinkSync(join(tmpDir, "test.txt")); } catch {}
}

async function main() {
  testNormalizePath();
  console.log("7.7 normalizePath: OK");

  testBuiltinNoFileSearch();
  console.log("7.9 BuiltinProvider no file_search: OK");

  await testListDirectory();
  console.log("7.4 list_directory returns modifiedTime/isSymlink: OK");

  await testFileReadEncoding();
  console.log("7.5 file_read encoding auto-detect: OK");

  await testFileEditCreateIfMissing();
  console.log("7.6 file_edit create_if_missing: OK");

  await testGrepLiteral();
  console.log("7.2/7.3 grep literal mode: OK");

  console.log("tool-enhancements.smoke: all passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
