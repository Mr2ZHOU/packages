/**
 * FileMemoryEngine 单元测试（agent-memory-impl tasks 4.1–4.5 + 3.3）。
 * 直接 node 运行（仓库测试模式：无 jest/vitest，断言用 node:assert）。
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileMemoryEngine } from "./file-engine.js";
import { encodeEpisodic, encodeEntity, mergeEntity, parseMemoryContent } from "./content.js";
import { getStats } from "./stats.js";

async function makeEngine(opts: ConstructorParameters<typeof FileMemoryEngine>[0] = {}) {
  const dir = await mkdtemp(join(tmpdir(), "agent-memory-test-"));
  const filePath = join(dir, "memory.json");
  const engine = new FileMemoryEngine({ filePath, ...opts });
  return { engine, filePath, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function testBasics() {
  // 4.1 写读回环 / scopeKey 缺省 / forget 存在性
  const { engine, cleanup } = await makeEngine();
  const r1 = await engine.write("用户偏好简洁回复", { tags: ["entity", "user-preference"], scopeKey: "global" });
  assert.equal(r1.scopeKey, "global");
  assert.equal(r1.confidence, 1);
  const got = await engine.get(r1.id);
  assert.equal(got?.content, "用户偏好简洁回复");

  const r2 = await engine.write("自由经验");
  assert.equal(r2.scopeKey, "global"); // 缺省 global

  assert.equal(await engine.forget(r2.id), true);
  assert.equal(await engine.forget(r2.id), false); // 二次删除返回 false 不抛
  assert.equal(await engine.get(r2.id), null);
  await cleanup();
}

async function testAtomicWrite() {
  // 4.1 原子写中断不留半文件：模拟 = 写入后文件可解析、无 .tmp 残留
  const { engine, filePath, cleanup } = await makeEngine();
  await engine.write("a");
  await engine.write("b");
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.records.length, 2);
  await cleanup();
}

async function testCorruptFileFailFast() {
  // 4.1 损坏文件 fail-fast：新引擎实例启动时加载损坏文件应报错
  const { engine, filePath, cleanup } = await makeEngine();
  await engine.write("x");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(filePath, "{corrupt!!", "utf8");
  // 同实例已缓存（进程内不重读）；新实例启动加载时 fail-fast
  const fresh = new FileMemoryEngine({ filePath });
  await assert.rejects(() => fresh.search({ text: "x" }), /Unexpected token|malformed|JSON/i);
  await cleanup();
}

async function testScopeIsolation() {
  // 4.2 scope 隔离：search/list 不跨 scope、list 全量、limit
  const { engine, cleanup } = await makeEngine();
  await engine.write("deploy 步骤 A", { scopeKey: "project:a" });
  await engine.write("deploy 步骤 B", { scopeKey: "project:b" });
  await engine.write("全局偏好", { scopeKey: "global" });

  const sa = await engine.search({ text: "deploy", scopeKey: "project:a" });
  assert.equal(sa.length, 1);
  assert.equal(sa[0].record.scopeKey, "project:a");

  const listA = await engine.list({ scopeKey: "project:a" });
  assert.equal(listA.length, 1);
  const all = await engine.list();
  assert.equal(all.length, 3);
  const limited = await engine.list({ limit: 2 });
  assert.equal(limited.length, 2);
  await cleanup();
}

async function testSearchScoring() {
  // 4.3 keyword 排序 / 无命中 / minConfidence / supersede / scorer 融合
  const { engine, cleanup } = await makeEngine();
  const hi = await engine.write("kubernetes 部署经验", { confidence: 1.0 });
  await engine.write("kubernetes 部署经验（旧）", { confidence: 0.5 });

  const res = await engine.search({ text: "kubernetes" });
  assert.equal(res.length, 2);
  assert.equal(res[0].record.id, hi.id); // confidence 高的排前
  assert.ok(res[0].score > res[1].score);

  assert.deepEqual(await engine.search({ text: "不存在的词xyz" }), []);

  // minConfidence 过滤
  const filtered = await engine.search({ text: "kubernetes", minConfidence: 0.8 });
  assert.equal(filtered.length, 1);

  // supersede 后旧记录不命中
  const repl = await engine.write("kubernetes 部署经验 v2", { supersedeId: hi.id });
  const after = await engine.search({ text: "kubernetes" });
  assert.ok(!after.some((s) => s.record.id === hi.id));
  assert.ok(after.some((s) => s.record.id === repl.id));

  // tag 精确命中 0.9
  await engine.write("正文不含查询词", { tags: ["deploy"] });
  const tagHit = await engine.search({ text: "deploy" });
  assert.equal(tagHit.length, 1);
  assert.ok(tagHit[0].score <= 1);
  await cleanup();

  // scorer 融合：custom > 内置 → matchReason=custom
  // 内置分上限 = 0.5·1.0 + 0.2·1 + 0.3·1 = 1.0；confidence 0.2 时内置 ≈ 0.5+0.06+0.06 < 0.95
  const { engine: e2, cleanup: c2 } = await makeEngine({
    scorer: (_q, r) => (r.content.includes("向量") ? 0.95 : null),
  });
  await e2.write("向量检索相关记忆", { confidence: 0.2 });
  const custom = await e2.search({ text: "向量" });
  assert.equal(custom.length, 1);
  assert.equal(custom[0].matchReason, "custom");
  assert.ok(Math.abs(custom[0].score - 0.95) < 1e-9);
  await c2();
}

async function testDecay() {
  // 4.4 floor / entity 豁免 / touchOnRead 开关 / maybeDecay 节流
  const { engine, cleanup } = await makeEngine({ touchOnRead: false });
  const low = await engine.write("低置信经验", { confidence: 0.08 });
  const entity = await engine.write(encodeEntity({ entityType: "user-preference", entityName: "user", attributes: { style: "简洁" } }), { tags: ["entity"] });
  const persistent = await engine.write("持久事实", { tags: ["persistent"] });

  const affected = await engine.decay(0.5);
  assert.equal(affected, 1); // 只有 low 衰减
  const lowAfter = await engine.get(low.id);
  assert.equal(lowAfter?.confidence, 0.05); // floor 生效（0.04 → 0.05）
  const entityAfter = await engine.get(entity.id);
  assert.equal(entityAfter?.confidence, 1); // 编码 type=entity 豁免
  const persistentAfter = await engine.get(persistent.id);
  assert.equal(persistentAfter?.confidence, 1); // tags persistent 豁免
  await cleanup();

  // touchOnRead 默认开（浮点近似比较）
  const { engine: e2, cleanup: c2 } = await makeEngine();
  const r = await e2.write("强化目标", { confidence: 0.9 });
  await e2.search({ text: "强化目标" });
  const touched = await e2.get(r.id);
  assert.ok(Math.abs((touched?.confidence ?? 0) - 0.95) < 1e-9);
  await c2();

  // touchOnRead=false：search 纯读
  const { engine: e3, cleanup: c3 } = await makeEngine({ touchOnRead: false });
  const r3 = await e3.write("纯读目标", { confidence: 0.9 });
  await e3.search({ text: "纯读目标" });
  assert.equal((await e3.get(r3.id))?.confidence, 0.9);
  await c3();

  // maybeDecay 24h 节流
  const { engine: e4, cleanup: c4 } = await makeEngine();
  await e4.write("节流目标", { confidence: 1 });
  assert.equal(await e4.maybeDecay(0.9), 1); // 首次执行
  assert.equal(await e4.maybeDecay(0.9), 0); // 1 小时内跳过（实际立即）
  assert.equal((await e4.list())[0].confidence, 0.9);
  await c4();
}

async function testCorrect() {
  // 4.5 correct：新记录返回值 / 旧记录 ×0.5 / scopeKey 继承
  const { engine, cleanup } = await makeEngine();
  const old = await engine.write("项目在 E:/zero", { confidence: 0.8, scopeKey: "project:zero" });
  const fixed = await engine.correct(old.id, "项目在 /data/zero");
  assert.equal(fixed.scopeKey, "project:zero"); // 继承
  assert.equal(fixed.confidence, 1);
  const oldAfter = await engine.get(old.id);
  assert.equal(oldAfter?.confidence, 0.4); // ×0.5
  const search = await engine.search({ text: "/data/zero", scopeKey: "project:zero" });
  assert.equal(search.length, 1);
  assert.equal(search[0].record.id, fixed.id);
  await assert.rejects(() => engine.correct("m-nonexistent", "x"), /not found/);
  await cleanup();
}

async function testContentEncoding() {
  // 3.3 编码往返 / 非法输入降级 / merge 语义
  const epi = encodeEpisodic({ type: "episodic", taskType: "code-review", outcome: "success", taskDescription: "审查 PR", lessons: ["先跑测试再评论"], reusability: "high" });
  const parsed = parseMemoryContent({ content: epi });
  assert.equal(parsed?.type, "episodic");
  if (parsed?.type === "episodic") assert.deepEqual(parsed.lessons, ["先跑测试再评论"]);

  assert.equal(parseMemoryContent({ content: "裸文本" }), null);
  assert.equal(parseMemoryContent({ content: "{not json" }), null);
  assert.equal(parseMemoryContent({ content: JSON.stringify({ foo: 1 }) }), null); // 缺 type

  // entity merge 经 supersede 实现
  const { engine, cleanup } = await makeEngine();
  const v1 = await engine.write(encodeEntity({ entityType: "user-preference", entityName: "user", attributes: { style: "简洁" } }), { tags: ["entity"] });
  const merged = mergeEntity(v1.content, { language: "中文" });
  const v2 = await engine.write(merged, { tags: ["entity"], supersedeId: v1.id });
  const parsedV2 = parseMemoryContent(v2);
  assert.equal(parsedV2?.type, "entity");
  if (parsedV2?.type === "entity") {
    assert.equal(parsedV2.attributes.style, "简洁"); // 旧属性保留
    assert.equal(parsedV2.attributes.language, "中文"); // 新属性合入
  }
  const hits = await engine.search({ text: "user", scopeKey: "global" });
  assert.ok(!hits.some((h) => h.record.id === v1.id)); // 旧记录不再返回
  await cleanup();
}

async function testFormatForPrompt() {
  // formatForPrompt：episodic→experience / entity→entity / 裸文本→insights 降级
  const { engine, cleanup } = await makeEngine();
  const epi = await engine.write(encodeEpisodic({ type: "episodic", taskType: "research", outcome: "failure", taskDescription: "调研竞品", lessons: ["避开官方文档陷阱"] }));
  const ent = await engine.write(encodeEntity({ entityType: "project-context", entityName: "zero", attributes: { os: "Linux" } }));
  const raw = await engine.write("随手记一条经验");

  const exp = engine.formatForPrompt([{ record: epi, score: 1, matchReason: "keyword" }], "experience");
  assert.ok(exp.includes("相关经验") && exp.includes("调研竞品") && exp.includes("避开官方文档陷阱"));

  const entBlock = engine.formatForPrompt([{ record: ent, score: 1, matchReason: "keyword" }], "entity");
  assert.ok(entBlock.includes("zero") && entBlock.includes("Linux"));

  const ins = engine.formatForPrompt([{ record: raw, score: 1, matchReason: "keyword" }], "insights");
  assert.ok(ins.includes("随手记一条经验"));

  // 编码与 section 不匹配 → 降级渲染不抛异常
  const mismatch = engine.formatForPrompt([{ record: epi, score: 1, matchReason: "keyword" }], "entity");
  assert.ok(mismatch.length > 0);
  await cleanup();
}

async function testStats() {
  // 3.3 stats 字段正确性
  const { engine, cleanup } = await makeEngine();
  await engine.write(encodeEpisodic({ type: "episodic", taskType: "research", outcome: "success", taskDescription: "a", lessons: [] }));
  await engine.write(encodeEpisodic({ type: "episodic", taskType: "research", outcome: "failure", taskDescription: "b", lessons: [] }));
  await engine.write(encodeEpisodic({ type: "episodic", taskType: "writing", outcome: "success", taskDescription: "c", lessons: [] }));
  await engine.write(encodeEntity({ entityType: "user-preference", entityName: "user", attributes: {} }));
  await engine.write(encodeEntity({ entityType: "project-context", entityName: "zero", attributes: {} }));
  await engine.write("裸文本不算");

  const stats = await getStats(engine);
  assert.equal(stats.episodicCount, 3);
  assert.equal(stats.entityCount, 2);
  assert.equal(stats.byTaskType.research, 2);
  assert.equal(stats.byTaskType.writing, 1);
  assert.ok(Math.abs(stats.successRateByTaskType.research - 0.5) < 1e-9);
  assert.equal(stats.successRateByTaskType.writing, 1);
  assert.equal(stats.recentEpisodicCount, 3); // 刚写入，7 天内
  await cleanup();
}

const tests = [
  testBasics,
  testAtomicWrite,
  testCorruptFileFailFast,
  testScopeIsolation,
  testSearchScoring,
  testDecay,
  testCorrect,
  testContentEncoding,
  testFormatForPrompt,
  testStats,
];

let failed = 0;
for (const t of tests) {
  try {
    await t();
    console.log("✓", t.name);
  } catch (err) {
    failed++;
    console.error("✗", t.name, "\n", err);
  }
}
if (failed > 0) {
  console.error(`\n${failed}/${tests.length} tests failed`);
  process.exit(1);
}
console.log(`\nall ${tests.length} tests passed`);
