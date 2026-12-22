import { describe, it, expect } from "vitest";
import { shouldUseScriptFile } from "../shell.js";
import { bashShellExecutor } from "../../shell/bash-exec.js";
import { getPlatform } from "../../platform.js";
import { readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("shouldUseScriptFile", () => {
  it("detects heredoc syntax", () => {
    expect(shouldUseScriptFile("cat <<'EOF'\nhello\nEOF")).toBe(true);
    expect(shouldUseScriptFile("cat <<-EOF\nhello\nEOF")).toBe(true);
    expect(shouldUseScriptFile("cat << EOF\nhello\nEOF")).toBe(true);
  });

  it("detects multiline scripts (5+ lines)", () => {
    const fiveLines = "echo 1\necho 2\necho 3\necho 4\necho 5";
    expect(shouldUseScriptFile(fiveLines)).toBe(true);
    const sixLines = "echo 1\necho 2\necho 3\necho 4\necho 5\necho 6";
    expect(shouldUseScriptFile(sixLines)).toBe(true);
  });

  it("does not route simple commands", () => {
    expect(shouldUseScriptFile("npm run build")).toBe(false);
    expect(shouldUseScriptFile("echo hello")).toBe(false);
    expect(shouldUseScriptFile("cd /tmp && npm install")).toBe(false);
    const fourLines = "echo 1\necho 2\necho 3\necho 4";
    expect(shouldUseScriptFile(fourLines)).toBe(false);
  });
});

describe("bashShellExecutor.runScript", () => {
  const platform = getPlatform();
  const isBashAvailable = platform.shellBin.includes("bash");

  it.skipIf(!isBashAvailable)("executes multi-line script with for loop and nested quotes", async () => {
    const script = `for i in 1 2 3; do
  echo "item $i: \\"nested\\""
done`;
    const result = await bashShellExecutor.runScript(script, 10000, 5000);
    expect(result.success).toBe(true);
    expect(result.output).toContain("item 1: \"nested\"");
    expect(result.output).toContain("item 2: \"nested\"");
    expect(result.output).toContain("item 3: \"nested\"");
  });

  it.skipIf(!isBashAvailable)("executes script with stdin", async () => {
    const script = `while IFS= read -r line; do
  echo "got: $line"
done`;
    // Trailing newline ensures last line is read by `while read`
    const result = await bashShellExecutor.runScript(script, 10000, 5000, undefined, "hello\nworld\n");
    expect(result.success).toBe(true);
    expect(result.output).toContain("got: hello");
    expect(result.output).toContain("got: world");
  });

  it.skipIf(!isBashAvailable)("deletes temp file after execution", async () => {
    const beforeFiles = new Set(readdirSync(tmpdir()).filter(f => f.startsWith("zero-script-")));
    const script = "echo test";
    await bashShellExecutor.runScript(script, 10000, 5000);
    const afterFiles = new Set(readdirSync(tmpdir()).filter(f => f.startsWith("zero-script-")));
    // No new temp files should remain
    expect(afterFiles.size).toBe(beforeFiles.size);
  });

  it.skipIf(!isBashAvailable)("respects timeout", async () => {
    const script = "sleep 100";
    const result = await bashShellExecutor.runScript(script, 2000, 0);
    expect(result.timedOut).toBe(true);
    expect(result.success).toBe(false);
  });
});

describe("bashShellExecutor.run with stdin", () => {
  const platform = getPlatform();
  const isBashAvailable = platform.shellBin.includes("bash");

  it.skipIf(!isBashAvailable)("pipes stdin to command", async () => {
    const result = await bashShellExecutor.run(
      "cat",
      10000,
      5000,
      undefined,
      "piped-data",
    );
    expect(result.success).toBe(true);
    expect(result.output).toContain("piped-data");
  });
});

describe("normalizeWindowsPaths (via runBash)", () => {
  const platform = getPlatform();
  const isWindowsBash = platform.isWindows && platform.shellBin.includes("bash");

  it.skipIf(!isWindowsBash)("auto-quotes bare Windows paths", async () => {
    // Create a temp file
    const tmpFile = join(tmpdir(), `zero-test-${Date.now()}.txt`);
    writeFileSync(tmpFile, "test-content");
    try {
      // Convert to Windows-style path with backslashes
      const winPath = tmpFile.replace(/\//g, "\\");
      const result = await bashShellExecutor.run(`cat ${winPath}`, 10000, 5000);
      if (!result.success) {
        console.log("Path test failed. Output:", result.output, "Exit:", result.exitCode);
      }
      expect(result.success).toBe(true);
      expect(result.output).toContain("test-content");
    } finally {
      try { unlinkSync(tmpFile); } catch {}
    }
  });
});
