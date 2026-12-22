/**
 * 最小 vitest 兼容 shim —— 映射到 node:test + node:assert。
 *
 * 背景：monorepo 网络受限，vitest 依赖树（vite/esbuild/rollup 平台二进制）
 * 无法完整安装。本 shim 覆盖仓库测试实际使用的 API 子集：
 *   describe / it / expect / beforeEach / afterEach / vi（占位）
 *
 * 用法（替代 vitest 运行）：
 *   node --import ./vitest-shim.mjs --test src/__test__/*.test.ts
 * 或在 package.json 中配置 import map。
 *
 * expect 断言子集：toBeDefined / toContain / toBe / toEqual /
 * toBeDefined / toBeNull / toBeTruthy / toBeFalsy / toMatch / toHaveLength /
 * toBeGreaterThan / toBeLessThan / toThrow
 */

import { test, describe as nodeDescribe, before, after, beforeEach as nodeBeforeEach, afterEach as nodeAfterEach } from "node:test";
import { strict as assert } from "node:assert";

// ── expect 断言实现 ──

function makeExpect(actual) {
  const negated = false;
  const api = {
    toBe(expected) {
      assert.strictEqual(actual, expected);
    },
    toEqual(expected) {
      assert.deepStrictEqual(actual, expected);
    },
    toContain(expected) {
      if (typeof actual === "string") {
        assert.ok(actual.includes(expected), `expected string to contain ${JSON.stringify(expected)}, got: ${JSON.stringify(actual.slice(0, 200))}`);
      } else if (Array.isArray(actual)) {
        assert.ok(actual.includes(expected), `expected array to contain ${JSON.stringify(expected)}`);
      } else {
        throw new Error(`toContain: unsupported actual type ${typeof actual}`);
      }
    },
    toBeDefined() {
      assert.notStrictEqual(actual, undefined);
    },
    toBeUndefined() {
      assert.strictEqual(actual, undefined);
    },
    toBeNull() {
      assert.strictEqual(actual, null);
    },
    toBeTruthy() {
      assert.ok(actual);
    },
    toBeFalsy() {
      assert.ok(!actual);
    },
    toMatch(pattern) {
      if (typeof pattern === "string") {
        assert.ok(actual.includes(pattern), `expected to match ${JSON.stringify(pattern)}`);
      } else {
        assert.ok(pattern.test(actual), `expected to match ${pattern}`);
      }
    },
    toHaveLength(len) {
      assert.strictEqual(actual?.length, len);
    },
    toBeGreaterThan(n) {
      assert.ok(actual > n, `expected ${actual} > ${n}`);
    },
    toBeGreaterThanOrEqual(n) {
      assert.ok(actual >= n, `expected ${actual} >= ${n}`);
    },
    toBeLessThan(n) {
      assert.ok(actual < n, `expected ${actual} < ${n}`);
    },
    toBeLessThanOrEqual(n) {
      assert.ok(actual <= n, `expected ${actual} <= ${n}`);
    },
    async toThrow(expected) {
      let threw = null;
      try {
        await (typeof actual === "function" ? actual() : actual);
      } catch (e) {
        threw = e;
      }
      assert.ok(threw, "expected function to throw");
      if (expected !== undefined) {
        const msg = threw.message ?? String(threw);
        if (typeof expected === "string") assert.ok(msg.includes(expected));
        else assert.ok(expected.test(msg));
      }
    },
    toThrow(expected) {
      let threw = null;
      try {
        actual();
      } catch (e) {
        threw = e;
      }
      assert.ok(threw, "expected function to throw");
      if (expected !== undefined) {
        const msg = threw.message ?? String(threw);
        if (typeof expected === "string") assert.ok(msg.includes(expected));
        else assert.ok(expected.test(msg));
      }
    },
    toMatchObject(expected) {
      for (const [key, value] of Object.entries(expected)) {
        assert.deepStrictEqual(actual?.[key], value);
      }
    },
    get not() {
      // 简化 not：包装每个断言取反
      const neg = {};
      for (const key of Object.keys(api)) {
        if (key === "not" || key === "resolves" || key === "rejects") continue;
        neg[key] = (...args) => {
          try {
            api[key](...args);
          } catch {
            return; // 取反成功
          }
          throw new Error(`expected NOT ${key}(${args.map(String).join(", ")})`);
        };
      }
      return neg;
    },
  };
  return api;
}

// ── describe / it / hooks ──

export function describe(name, fn) {
  return nodeDescribe(name, fn);
}

export function it(name, fn) {
  return test(name, fn);
}
it.skip = (name, fn) => test(name, { skip: true }, fn);
it.only = (name, fn) => test(name, { only: true }, fn);

export const test2 = test;

export function beforeEach(fn) {
  return nodeBeforeEach(fn);
}

export function afterEach(fn) {
  return nodeAfterEach(fn);
}

export function beforeAll(fn) {
  return before(fn);
}

export function afterAll(fn) {
  return after(fn);
}

// vi 占位：仓库测试 import 了 vi 但未实际调用其方法
export const vi = new Proxy({}, {
  get(_target, prop) {
    // 常用 mock API 的最小实现
    if (prop === "fn") {
      return (impl) => impl ?? (() => undefined);
    }
    if (prop === "spyOn") {
      return () => ({ mockRestore: () => {}, mockReturnValue: () => {}, mockImplementation: () => {} });
    }
    if (prop === "restoreAllMocks" || prop === "clearAllMocks" || prop === "resetAllMocks") {
      return () => {};
    }
    return () => undefined;
  },
});

export { makeExpect as expect };
export default { describe, it, expect: makeExpect, beforeEach, afterEach, vi };
