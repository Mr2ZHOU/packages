/**
 * computeLineDiff 行级 diff 单元测试（§change-diff）
 *
 * 验证不依赖 git 的 before/after 行级 diff 结构：
 * - 单行替换 / 多行替换
 * - 插入（create / 中间插入）
 * - 删除
 * - 无变化（空 hunks + 0 additions/deletions）
 * - 多段变更（两个 hunk）
 * - 行号 oldLine/newLine 自洽
 */

import { describe, it, expect } from "vitest";
import { computeLineDiff } from "../file-ops.js";

// ── 单行替换 ──

describe("computeLineDiff - 单行替换", () => {
  it("替换中间一行产生 1 add + 1 delete", () => {
    const diff = computeLineDiff("line1\nline2\nline3", "line1\nCHANGED\nline3");

    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
    expect(diff.hunks.length).toBe(1);

    const hunk = diff.hunks[0]!;
    const types = hunk.lines.map((l) => l.type);
    expect(types).toEqual(["context", "delete", "add", "context"]);
    expect(hunk.lines.find((l) => l.type === "delete")!.text).toBe("line2");
    expect(hunk.lines.find((l) => l.type === "add")!.text).toBe("CHANGED");
  });

  it("add 行携带 newLine、delete 行携带 oldLine、context 行两者都有", () => {
    const diff = computeLineDiff("line1\nline2\nline3", "line1\nCHANGED\nline3");
    const hunk = diff.hunks[0]!;

    const ctx = hunk.lines.filter((l) => l.type === "context");
    expect(ctx.length).toBe(2);
    for (const c of ctx) {
      expect(c.oldLine).toBeGreaterThan(0);
      expect(c.newLine).toBeGreaterThan(0);
    }

    const del = hunk.lines.find((l) => l.type === "delete")!;
    expect(del.oldLine).toBe(2);
    expect(del.newLine).toBeUndefined();

    const add = hunk.lines.find((l) => l.type === "add")!;
    expect(add.newLine).toBe(2);
    expect(add.oldLine).toBeUndefined();
  });
});

// ── 多行替换 ──

describe("computeLineDiff - 多行替换", () => {
  it("连续多行替换统计正确", () => {
    const diff = computeLineDiff("a\nb\nc\nd", "a\nx\ny\nd");

    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(2);
    expect(diff.hunks.length).toBe(1);

    const hunk = diff.hunks[0]!;
    const dels = hunk.lines.filter((l) => l.type === "delete");
    const adds = hunk.lines.filter((l) => l.type === "add");
    expect(dels.map((l) => l.text)).toEqual(["b", "c"]);
    expect(adds.map((l) => l.text)).toEqual(["x", "y"]);
  });
});

// ── 插入（create） ──

describe("computeLineDiff - 插入", () => {
  it("空文本到非空文本产生纯 add", () => {
    const diff = computeLineDiff("", "line1\nline2\nline3");

    expect(diff.additions).toBe(3);
    expect(diff.deletions).toBe(0);
    expect(diff.hunks.length).toBe(1);

    const hunk = diff.hunks[0]!;
    expect(hunk.lines.every((l) => l.type === "add")).toBe(true);
    expect(hunk.lines.map((l) => l.text)).toEqual(["line1", "line2", "line3"]);
  });

  it("中间插入一行只统计 1 add", () => {
    const diff = computeLineDiff("line1\nline2", "line1\ninserted\nline2");

    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(0);
    expect(diff.hunks.length).toBe(1);

    const add = diff.hunks[0]!.lines.find((l) => l.type === "add")!;
    expect(add.text).toBe("inserted");
    expect(add.newLine).toBe(2);
  });
});

// ── 删除 ──

describe("computeLineDiff - 删除", () => {
  it("非空文本到空文本产生纯 delete", () => {
    const diff = computeLineDiff("old line", "");

    expect(diff.additions).toBe(0);
    expect(diff.deletions).toBe(1);
    expect(diff.hunks.length).toBe(1);

    const hunk = diff.hunks[0]!;
    expect(hunk.lines.every((l) => l.type === "delete")).toBe(true);
    expect(hunk.lines.map((l) => l.text)).toEqual(["old line"]);
  });

  it("删除中间一行只统计 1 delete", () => {
    const diff = computeLineDiff("line1\nline2\nline3", "line1\nline3");

    expect(diff.deletions).toBe(1);
    expect(diff.additions).toBe(0);

    const del = diff.hunks[0]!.lines.find((l) => l.type === "delete")!;
    expect(del.text).toBe("line2");
    expect(del.oldLine).toBe(2);
  });
});

// ── 无变化 ──

describe("computeLineDiff - 无变化", () => {
  it("内容相同返回空 hunks + 0 统计", () => {
    const diff = computeLineDiff("same content", "same content");

    expect(diff.additions).toBe(0);
    expect(diff.deletions).toBe(0);
    expect(diff.hunks).toEqual([]);
  });

  it("空到空返回空 hunks", () => {
    const diff = computeLineDiff("", "");

    expect(diff.additions).toBe(0);
    expect(diff.deletions).toBe(0);
    expect(diff.hunks).toEqual([]);
  });
});

// ── 多段变更 ──

describe("computeLineDiff - 多段变更", () => {
  it("两段不连续替换产生两个 hunk", () => {
    // 两处改动相距 > 3 行上下文（b→B 与 i→I 之间隔 6 行），应拆成两个 hunk
    const oldText = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const newText = ["a", "B", "c", "d", "e", "f", "g", "h", "I", "j"].join("\n");
    const diff = computeLineDiff(oldText, newText);

    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(2);
    expect(diff.hunks.length).toBe(2);

    const hunk1 = diff.hunks[0]!;
    const hunk2 = diff.hunks[1]!;
    expect(hunk1.lines.find((l) => l.type === "delete")!.text).toBe("b");
    expect(hunk1.lines.find((l) => l.type === "add")!.text).toBe("B");
    expect(hunk2.lines.find((l) => l.type === "delete")!.text).toBe("i");
    expect(hunk2.lines.find((l) => l.type === "add")!.text).toBe("I");
  });
});
