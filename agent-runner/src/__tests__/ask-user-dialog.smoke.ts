// @ts-nocheck — smoke 测试用 tsx 直接跑
/**
 * AskUserQuestion manager + SdkRunner 接线 smoke。
 *   npx tsx packages/agent-runner/src/__tests__/ask-user-dialog.smoke.ts
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  askUserQuestionManager,
  ASK_USER_QUESTION_KIND,
  type AskQuestionItem,
} from "../ask-user/manager.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
function it(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(() => fn())
    .then(
      () => {
        pass++;
        console.log("  ✓", name);
      },
      (err: unknown) => {
        fail++;
        console.error("  ✗", name);
        console.error("    ", err instanceof Error ? err.message : err);
      },
    );
}

const SAMPLE_QUESTIONS: AskQuestionItem[] = [
  {
    question: "使用哪种语言？",
    header: "lang",
    options: [
      { label: "中文", description: "简体中文" },
      { label: "English", description: "English" },
    ],
  },
];

async function run(): Promise<void> {
  console.log("agent-runner/ask-user-dialog smoke");

  await it("ASK_USER_QUESTION_KIND 常量对齐 SDK", () => {
    assert.equal(ASK_USER_QUESTION_KIND, "permission_ask_user_question");
  });

  await it("setListeners + ask + resolve 完整链路", async () => {
    askUserQuestionManager.resetSession();
    const received: string[] = [];
    askUserQuestionManager.setListeners({
      onRequest: (req) => received.push(req.id),
    });

    const pending = askUserQuestionManager.ask(SAMPLE_QUESTIONS, { toolUseId: "tu_1" });
    assert.equal(received.length, 1);
    const id = received[0];
    assert.ok(askUserQuestionManager.resolve(id, [["中文"]]));
    const res = await pending;
    assert.equal(res.status, "answered");
    assert.deepEqual(res.answers, [["中文"]]);
    askUserQuestionManager.setListeners(null);
  });

  await it("无 listener 时 ask 立即 cancelled（headless / canAskUser:false 场景）", async () => {
    askUserQuestionManager.resetSession();
    askUserQuestionManager.setListeners(null);
    const res = await askUserQuestionManager.ask(SAMPLE_QUESTIONS);
    assert.equal(res.status, "cancelled");
    assert.match(res.reason, /no interactive listener/i);
  });

  await it("无超时，等待用户 cancel", async () => {
    askUserQuestionManager.resetSession();
    let id = "";
    askUserQuestionManager.setListeners({
      onRequest: (req) => {
        id = req.id;
      },
    });
    const pending = askUserQuestionManager.ask(SAMPLE_QUESTIONS);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(id);
    assert.ok(askUserQuestionManager.cancel(id, "cancelled by user"));
    const res = await pending;
    assert.equal(res.status, "cancelled");
    askUserQuestionManager.setListeners(null);
  });

  await it("cancel 返回 cancelled", async () => {
    askUserQuestionManager.resetSession();
    let id = "";
    askUserQuestionManager.setListeners({
      onRequest: (req) => {
        id = req.id;
      },
    });
    const pending = askUserQuestionManager.ask(SAMPLE_QUESTIONS);
    assert.ok(id);
    assert.ok(askUserQuestionManager.cancel(id, "cancelled by user"));
    const res = await pending;
    assert.equal(res.status, "cancelled");
    askUserQuestionManager.setListeners(null);
  });

  await it("SdkRunner 在 canUseTool 中拦截 AskUserQuestion 并调用 askUserQuestionManager", () => {
    const src = readFileSync(join(__dirname, "../sdk-runner.ts"), "utf8");
    assert.ok(src.includes("const askUserEnabled = supportAskUser !== false"));
    // canUseTool 应在 AskUserQuestion 时调用 askUserQuestionManager.ask
    assert.ok(src.includes('toolName === "AskUserQuestion"'), "canUseTool 应拦截 AskUserQuestion");
    assert.ok(src.includes("askUserQuestionManager.ask("), "canUseTool 应调用 askUserQuestionManager.ask");
    // answers 应注入 updatedInput 供 CLI tool call() 使用
    assert.ok(src.includes("answers: answersObj"), "canUseTool 应把 answers 注入 updatedInput");
    // 不应再有 onUserDialog / supportedDialogKinds（AskUserQuestion 不走 request_user_dialog）
    assert.ok(!src.includes("onUserDialog: handleAskUserDialog"), "不应再使用 onUserDialog 处理 AskUserQuestion");
    assert.ok(!src.includes("supportedDialogKinds"), "不应再使用 supportedDialogKinds");
  });

  await it("SdkRunner 在 askUserEnabled 时把 AskUserQuestion 加回内置工具集（但不进 allowedTools）", () => {
    const src = readFileSync(join(__dirname, "../sdk-runner.ts"), "utf8");
    assert.ok(
      src.includes('askUserEnabled ? ["AskUserQuestion"]'),
      "builtinTools 应按 askUserEnabled 注入 AskUserQuestion",
    );
    // AskUserQuestion 不应在 allowedTools 中——否则会被自动放行，跳过 canUseTool
    assert.ok(
      !src.includes('allowedTools.push("AskUserQuestion")'),
      "allowedTools 不应包含 AskUserQuestion（会导致跳过 canUseTool 拦截）",
    );
    assert.ok(src.includes("tools: builtinTools"), "SDK options.tools 应使用 builtinTools");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
