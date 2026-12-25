import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import {
  listArchiveEntries,
  readArchiveEntry,
} from "./archive-ops.js";
import { queryLogs } from "./log-query.js";
import { createArchiveTools } from "./tools/archive.js";
import { buildWindowsPythonFailureHint } from "./tools/shell.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipSpecEntry {
  name: string;
  data: Buffer;
  compress?: boolean;
  externalAttr?: number;
  flags?: number;
}

function buildZipBuffer(entries: ZipSpecEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const method = item.compress ? 8 : 0;
    const payload = item.compress ? deflateRawSync(item.data) : item.data;
    const checksum = crc32(item.data);
    const flags = item.flags ?? 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(item.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix creator
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(item.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((item.externalAttr ?? (0o100644 << 16)) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("archive_list, archive_read (pagination & tail), and multi-ZIP log_query aggregate request_id without modifying originals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-tools-archive-"));
  try {
    const zipPaths: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const p = join(dir, `prod-logs-0${i}.zip`);
      const content = [
        `2026-12-25 10:0${i}:00.000 INFO boot version=2.4.${i} commit=abc123${i}`,
        `2026-12-25 10:0${i}:01.100 INFO request_id=req-alpha stage=start node=${i}`,
        `2026-12-25 10:0${i}:02.200 ERROR request_id=req-alpha code=E_TIMEOUT detail=upstream_${i}`,
        `2026-12-25 10:0${i}:03.300 ERROR request_id=req-beta code=E_AUTH detail=token_${i}`,
        ...(i <= 2 ? [`2026-12-25 10:0${i}:04.400 ERROR request_id=req-alpha code=E_RETRY`] : []),
      ].join("\n");
      writeFileSync(p, buildZipBuffer([
        { name: `logs/node-${i}.log`, data: Buffer.from(content, "utf8"), compress: true },
        { name: `logs/meta-${i}.txt`, data: Buffer.from(`build_version=2.4.${i}\n`, "utf8"), compress: true },
      ]));
      zipPaths.push(p);
    }

    const beforeHashes = zipPaths.map(sha256File);

    const listed = await listArchiveEntries(zipPaths[0]!);
    assert.equal(listed.archiveKind, "zip");
    assert.equal(listed.entryCount, 2);
    assert.deepEqual(listed.entries.map(e => e.path), ["logs/meta-1.txt", "logs/node-1.log"]);

    const page1 = await readArchiveEntry(zipPaths[0]!, "logs/node-1.log", { startLine: 1, limit: 2 });
    assert.equal(page1.startLine, 1);
    assert.equal(page1.endLine, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextLine, 3);
    assert.match(page1.content, /version=2\.4\.1/);

    const tailRes = await readArchiveEntry(zipPaths[0]!, "logs/node-1.log", { tail: true, limit: 2 });
    assert.equal(tailRes.linesReturned, 2);
    assert.equal(tailRes.startLine, 4);
    assert.equal(tailRes.endLine, 5);
    assert.match(tailRes.content, /E_RETRY/);

    // Query across all 4 ZIP archives: aggregate by request_id on ERROR lines
    const agg = await queryLogs(zipPaths, {
      entryGlob: "*.log",
      pattern: "ERROR",
      groupByRegex: "request_id=([A-Za-z0-9_-]+)",
      contextLines: 1,
    });
    assert.equal(agg.truncated, false);
    assert.equal(agg.sources.length, 4);
    assert.equal(agg.totalMatches, 10); // 4 alpha + 2 retry alpha + 4 beta
    assert.equal(agg.groups?.length, 2);
    assert.equal(agg.groups?.[0]?.key, "req-alpha");
    assert.equal(agg.groups?.[0]?.count, 6);
    assert.equal(agg.groups?.[0]?.firstTimestamp, "2026-12-25 10:01:02.200");
    assert.equal(agg.groups?.[0]?.lastTimestamp, "2026-12-25 10:04:02.200");
    assert.equal(agg.groups?.[1]?.key, "req-beta");
    assert.equal(agg.groups?.[1]?.count, 4);
    assert.ok(agg.matches[0]?.before?.length === 1);
    assert.ok(agg.matches[0]?.after?.length === 1);

    // Version check across all 4 ZIPs
    const ver = await queryLogs(zipPaths, { pattern: "version=", regex: false });
    assert.equal(ver.totalMatches, 8); // 4 in node-*.log + 4 in meta-*.txt

    // Verify original ZIP files are completely untouched
    const afterHashes = zipPaths.map(sha256File);
    assert.deepEqual(afterHashes, beforeHashes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive_read auto-detects GB18030 Chinese logs and supports .gz single-member logs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-tools-gbk-"));
  try {
    // GB18030 bytes for "错误: 连接超时\n正常\n"
    const gbkBytes = Buffer.from([0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0xc1, 0xac, 0xbd, 0xd3, 0xb3, 0xac, 0xca, 0xb1, 0x0a, 0xd5, 0xfd, 0xb3, 0xa3, 0x0a]);
    const zipPath = join(dir, "gbk.zip");
    writeFileSync(zipPath, buildZipBuffer([{ name: "app.log", data: gbkBytes, compress: true }]));

    const readRes = await readArchiveEntry(zipPath, "app.log");
    assert.equal(readRes.encoding, "gb18030");
    assert.match(readRes.content, /错误: 连接超时/);
    assert.match(readRes.content, /正常/);

    const gzPath = join(dir, "service.log.gz");
    writeFileSync(gzPath, gzipSync(Buffer.from("2026-12-25 11:00:00 INFO request_id=gz-1 ok\n", "utf8")));
    const gzQuery = await queryLogs([gzPath], { groupByRegex: "request_id=([a-z0-9-]+)" });
    assert.equal(gzQuery.totalMatches, 1);
    assert.equal(gzQuery.groups?.[0]?.key, "gz-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive_list and archive_read reject Zip-Slip, symlinks, encrypted entries, excessive entries, and Zip-Bomb ratios", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-tools-security-"));
  try {
    // 1. Zip-Slip path traversal
    const slipZip = join(dir, "slip.zip");
    writeFileSync(slipZip, buildZipBuffer([{ name: "../escape.log", data: Buffer.from("bad") }]));
    await assert.rejects(() => listArchiveEntries(slipZip), /路径|relative|不安全|invalid/i);

    // 2. Symlink entry
    const linkZip = join(dir, "symlink.zip");
    writeFileSync(linkZip, buildZipBuffer([{ name: "link.log", data: Buffer.from("/etc/passwd"), externalAttr: 0o120777 << 16 }]));
    await assert.rejects(() => listArchiveEntries(linkZip), /符号链接/);

    // 3. Encrypted entry (general purpose bit 0)
    const encZip = join(dir, "encrypted.zip");
    writeFileSync(encZip, buildZipBuffer([{ name: "secret.log", data: Buffer.from("cipher"), compress: true, flags: 0x0001 }]));
    await assert.rejects(() => listArchiveEntries(encZip), /加密/);

    // 4. Too many entries (> 1000)
    const manyZip = join(dir, "many.zip");
    const manyEntries: ZipSpecEntry[] = [];
    for (let i = 0; i < 1005; i++) {
      manyEntries.push({ name: `f_${i}.txt`, data: Buffer.from("x") });
    }
    writeFileSync(manyZip, buildZipBuffer(manyEntries));
    await assert.rejects(() => listArchiveEntries(manyZip), /超过安全上限/);

    // 5. Zip-Bomb compression ratio (> 10 MiB decompressed with > 100x ratio)
    const bombZip = join(dir, "bomb.zip");
    const zeroes = Buffer.alloc(11 * 1024 * 1024, 0x41); // 11 MiB of 'A' compresses to ~11 KiB (~1000x ratio)
    writeFileSync(bombZip, buildZipBuffer([{ name: "bomb.log", data: zeroes, compress: true }]));
    await assert.rejects(() => listArchiveEntries(bombZip), /Zip-Bomb/);
    await assert.rejects(() => readArchiveEntry(bombZip, "bomb.log"), /Zip-Bomb/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("log_query enforces scan byte cap, safe regex guard, and tool wrapper validates paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-tools-budget-"));
  try {
    const bigLog = join(dir, "big.log");
    const line = "2026-12-25 12:00:00 INFO request_id=req-big payload=" + "x".repeat(200) + "\n";
    writeFileSync(bigLog, line.repeat(600)); // ~150 KiB

    const capped = await queryLogs([bigLog], {
      pattern: "request_id=",
      maxScanBytes: 64 * 1024,
    });
    assert.equal(capped.truncated, true);
    assert.equal(capped.truncatedReason, "scan_byte_limit");
    assert.ok(capped.totalBytesScanned <= 64 * 1024);

    // Catastrophic regex rejected before scan
    await assert.rejects(() => queryLogs([bigLog], { pattern: "(a+)+$", regex: true }), /嵌套量词/);

    // Tool wrappers enforce validatePath
    const tools = createArchiveTools({
      validatePath: (p) => {
        if (p.includes("denied")) throw new Error("敏感路径拒绝访问");
      },
    });
    const listTool = tools.find(t => t.definition.name === "archive_list")!;
    const queryTool = tools.find(t => t.definition.name === "log_query")!;
    const deniedRes = await listTool.execute({ path: join(dir, "denied.zip") });
    assert.equal(deniedRes.success, false);
    assert.match(deniedRes.error ?? "", /敏感路径拒绝访问/);

    const okRes = await queryTool.execute({ paths: [bigLog], pattern: "req-big", maxMatches: 5 });
    assert.equal(okRes.success, true);
    assert.equal((okRes.data as { matches: unknown[] }).matches.length, 5);

    // archive_read auto-selects sole member for single-file ZIP and lists available members for multi-file ZIP
    const readTool = tools.find(t => t.definition.name === "archive_read")!;
    const singleZip = join(dir, "single.zip");
    const multiZip = join(dir, "multi.zip");
    writeFileSync(singleZip, buildZipBuffer([{ name: "logs/only.log", data: Buffer.from("hello-single-line\nsecond-line\n", "utf8"), compress: true }]));
    writeFileSync(multiZip, buildZipBuffer([
      { name: "logs/a.log", data: Buffer.from("alpha\n", "utf8"), compress: true },
      { name: "logs/b.log", data: Buffer.from("beta\n", "utf8"), compress: true },
    ]));

    const singleRead = await readTool.execute({ path: singleZip });
    assert.equal(singleRead.success, true);
    assert.equal((singleRead.data as { entry: string; content: string }).entry, "logs/only.log");
    assert.match((singleRead.data as { content: string }).content, /hello-single-line/);

    const multiMissingEntry = await readTool.execute({ path: multiZip });
    assert.equal(multiMissingEntry.success, false);
    assert.match(multiMissingEntry.error ?? "", /请提供要读取的 ZIP 成员路径（entry）/);
    assert.match(multiMissingEntry.error ?? "", /logs\/a\.log/);
    assert.match(multiMissingEntry.error ?? "", /logs\/b\.log/);

    // Alias tolerance (member / entryPath)
    const aliasRead = await readTool.execute({ path: multiZip, member: "logs/b.log" });
    assert.equal(aliasRead.success, true);
    assert.match((aliasRead.data as { content: string }).content, /beta/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildWindowsPythonFailureHint diagnoses Windows Store alias and idle timeout stalls", () => {
  const storeHint = buildWindowsPythonFailureHint({
    command: "python script.py",
    output: "Python was not found; run without arguments to install from the Microsoft Store",
    exitCode: 9009,
    idleTimedOut: false,
    isWindowsPowerShell: true,
  });
  assert.ok(storeHint);
  assert.match(storeHint, /Microsoft Store|WindowsApps/);
  assert.match(storeHint, /archive_list/);

  const idleHint = buildWindowsPythonFailureHint({
    command: "python3 parse_zips.py",
    output: "(no output)",
    exitCode: null,
    idleTimedOut: true,
    isWindowsPowerShell: true,
  });
  assert.ok(idleHint);
  assert.match(idleHint, /idleTimeoutMs/);
  assert.match(idleHint, /log_query/);

  // Non-Windows or non-Python commands return null
  assert.equal(
    buildWindowsPythonFailureHint({
      command: "python3 parse.py",
      output: "",
      exitCode: 1,
      idleTimedOut: true,
      isWindowsPowerShell: false,
    }),
    null,
  );
  assert.equal(
    buildWindowsPythonFailureHint({
      command: "node index.js",
      output: "",
      exitCode: 9009,
      idleTimedOut: true,
      isWindowsPowerShell: true,
    }),
    null,
  );
});
