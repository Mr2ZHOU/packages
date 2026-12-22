/**
 * listDir 隐藏目录/文件回归测试（修复 .agent 目录不展示的 bug）。
 *
 * 验证 listEntries 只过滤 node_modules，而保留 `.` 开头的隐藏条目，
 * 使 IDE 文件树能正常展示 .agent 等隐藏目录。
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { listDir } from "../file-ops.js";

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "zero-listdir-"));
  // 普通目录/文件
  await mkdir(path.join(dir, "src"));
  await writeFile(path.join(dir, "package.json"), "{}");
  // 隐藏目录（关键回归点）
  await mkdir(path.join(dir, ".agent"));
  await writeFile(path.join(dir, ".agent", "config.json"), "{}");
  // 隐藏文件
  await writeFile(path.join(dir, ".gitignore"), "node_modules\n");
  // 应被过滤的目录
  await mkdir(path.join(dir, "node_modules"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("listDir - 隐藏条目可见性", () => {
  it("返回 `.` 开头的隐藏目录（.agent）", async () => {
    const result = await listDir(dir, 1);
    const names = result.entries.map((e) => e.name);
    expect(names).toContain(".agent");
  });

  it("返回 `.` 开头的隐藏文件（.gitignore）", async () => {
    const result = await listDir(dir, 1);
    const names = result.entries.map((e) => e.name);
    expect(names).toContain(".gitignore");
  });

  it("隐藏目录类型为 directory", async () => {
    const result = await listDir(dir, 1);
    const agent = result.entries.find((e) => e.name === ".agent");
    expect(agent?.type).toBe("directory");
  });

  it("仍然过滤 node_modules", async () => {
    const result = await listDir(dir, 1);
    const names = result.entries.map((e) => e.name);
    expect(names).not.toContain("node_modules");
  });
});
