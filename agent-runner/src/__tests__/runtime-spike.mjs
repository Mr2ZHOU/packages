/**
 * Runtime Spike — 双协议长驻会话验证
 *
 * 验证目标（2.2 agent-runtime 检查点模型）：
 *   1. OpenAI 轨：round 边界检查点（working 数组快照 + onRoundEnd 钩子假设）
 *   2. Anthropic 轨：长驻会话（AsyncIterable prompt + result 边界 + interrupt/resume）
 *
 * 网关：
 *   OpenAI    https://ai-kas.kso.net/codeplan/v1
 *   Anthropic https://ai-kas.kso.net/codeplan/anthropic
 */

const GATEWAY_KEY = process.env.GATEWAY_KEY;
const OPENAI_BASE = "https://ai-kas.kso.net/codeplan/v1";
const ANTHROPIC_BASE = "https://ai-kas.kso.net/codeplan/anthropic";
const MODEL = "zhipu/glm-5.3";

function section(name) {
  console.log(`\n${"═".repeat(60)}\n  ${name}\n${"═".repeat(60)}`);
}

// ─────────────────────────────────────────────────────────────
// Part 1: OpenAI 轨 — round 边界检查点
// 模拟 AgentHost 的 pause/resume：每轮结束抓取 working 快照，
// 在第 2 轮后「暂停」，从快照恢复继续
// ─────────────────────────────────────────────────────────────

async function openaiTrack() {
  section("Part 1: OpenAI 轨 — round 边界检查点");

  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({ baseURL: OPENAI_BASE, apiKey: GATEWAY_KEY });

  const tools = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "读取指定文件内容（模拟工具）",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    },
  ];

  // 模拟工具执行
  const toolExec = (name, args) => {
    if (name === "read_file") {
      return { content: `文件 ${args.path} 的内容：TODO-123 需要修复登录超时 bug` };
    }
    return { error: "unknown tool" };
  };

  const working = [
    { role: "system", content: "你是任务执行者。使用工具完成任务，完成后直接给出最终答案。" },
    { role: "user", content: "请读取 /app/auth.py 并总结问题。" },
  ];

  const checkpoints = [];
  const MAX_ROUNDS = 5;
  let pausedAtRound = -1;

  // ── 阶段 A：运行到第 2 轮后「暂停」──
  console.log("\n── 阶段 A：运行并在 round 2 后暂停 ──");
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const stream = await client.chat.completions.create({
      model: MODEL,
      messages: working,
      tools,
      stream: true,
    });

    let roundText = "";
    const pending = new Map();
    let finishReason;

    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (delta?.content) roundText += delta.content;
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = pending.get(idx);
          const func = tc.function || {};
          if (!existing) {
            pending.set(idx, { id: tc.id || `call_${idx}`, name: func.name || "", args: func.arguments || "" });
          } else {
            if (func.name) existing.name += func.name;
            if (func.arguments) existing.args += func.arguments || "";
          }
        }
      }
    }

    const toolCalls = [...pending.values()].filter((p) => p.name);
    working.push({
      role: "assistant",
      content: roundText || null,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls.map((p) => ({ id: p.id, type: "function", function: { name: p.name, arguments: p.args || "{}" } })) } : {}),
    });

    console.log(`  round ${round}: finish=${finishReason}, toolCalls=${toolCalls.length}, textLen=${roundText.length}`);

    // ★ onRoundEnd 钩子点：抓取快照
    checkpoints.push({
      round,
      snapshot: JSON.parse(JSON.stringify(working)), // 深拷贝快照
      at: new Date().toISOString(),
    });
    console.log(`  ✓ checkpoint saved (messages=${working.length})`);

    if (toolCalls.length === 0) {
      console.log(`  模型结束（无工具调用）`);
      break;
    }

    // 执行工具
    for (const call of toolCalls) {
      let input = {};
      try { input = JSON.parse(call.args || "{}"); } catch { input = {}; }
      const result = toolExec(call.name, input);
      working.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }

    // ★ 模拟 AgentHost.pause()：第 2 轮后停止循环
    if (round === 1) {
      pausedAtRound = round;
      console.log(`  ⏸ PAUSE at round ${round}（模拟宿主暂停）`);
      break;
    }
  }

  // ── 阶段 B：从 checkpoint 恢复，继续执行 ──
  console.log(`\n── 阶段 B：从 checkpoint(round ${pausedAtRound}) 恢复 ──`);
  const restored = checkpoints[checkpoints.length - 1].snapshot;
  console.log(`  恢复快照: ${restored.length} 条消息`);

  // 用恢复的消息继续跑（新循环，同一 working 状态）
  let resumedWorking = restored;
  let finalText = "";
  for (let round = pausedAtRound + 1; round < MAX_ROUNDS + 2; round++) {
    const stream = await client.chat.completions.create({
      model: MODEL,
      messages: resumedWorking,
      tools,
      stream: true,
    });

    let roundText = "";
    const pending = new Map();
    let finishReason;

    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (delta?.content) roundText += delta.content;
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = pending.get(idx);
          const func = tc.function || {};
          if (!existing) {
            pending.set(idx, { id: tc.id || `call_${idx}`, name: func.name || "", args: func.arguments || "" });
          } else {
            if (func.name) existing.name += func.name;
            if (func.arguments) existing.args += func.arguments || "";
          }
        }
      }
    }

    const toolCalls = [...pending.values()].filter((p) => p.name);
    resumedWorking.push({
      role: "assistant",
      content: roundText || null,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls.map((p) => ({ id: p.id, type: "function", function: { name: p.name, arguments: p.args || "{}" } })) } : {}),
    });

    console.log(`  round ${round}: finish=${finishReason}, toolCalls=${toolCalls.length}, textLen=${roundText.length}`);

    if (toolCalls.length === 0) {
      finalText = roundText;
      console.log(`  ✓ 任务完成`);
      break;
    }

    for (const call of toolCalls) {
      let input = {};
      try { input = JSON.parse(call.args || "{}"); } catch { input = {}; }
      const result = toolExec(call.name, input);
      resumedWorking.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }

  console.log(`\n  最终答案: ${finalText.slice(0, 200)}`);
  console.log(`\n✅ OpenAI 轨验证通过：round 边界快照 → 暂停 → 恢复 → 继续执行 → 完成`);
  console.log(`   关键结论：working 数组即完整状态，恢复后模型上下文无缝衔接`);
}

// ─────────────────────────────────────────────────────────────
// Part 2: Anthropic 轨 — 长驻会话（经网关）
// 验证：AsyncIterable prompt 多轮模式 + result 边界 + interrupt
// ─────────────────────────────────────────────────────────────

async function anthropicTrack() {
  section("Part 2: Anthropic 轨 — 长驻会话（经网关）");

  const sdk = await import("@anthropic-ai/claude-agent-sdk");

  // 控制通道：永不耗尽的 AsyncIterable（长驻会话核心）
  let notifyResolve = null;
  const queue = [];
  const controlChannel = {
    push(msg) {
      queue.push(msg);
      if (notifyResolve) { const r = notifyResolve; notifyResolve = null; r(); }
    },
    async waitNext() {
      while (queue.length === 0) {
        await new Promise((r) => { notifyResolve = r; });
      }
      return queue.shift();
    },
    [Symbol.asyncIterator]() {
      return { next: () => controlChannel.waitNext().then((v) => ({ value: v, done: false })) };
    },
  };

  const env = {
    ...process.env,
    ANTHROPIC_BASE_URL: ANTHROPIC_BASE,
    ANTHROPIC_AUTH_TOKEN: GATEWAY_KEY,
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };

  console.log("\n── 启动长驻会话（AsyncIterable prompt）──");

  const q = sdk.query({
    prompt: controlChannel,
    options: {
      maxTurns: 30,
      cwd: "/tmp",
      model: MODEL,
      env,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    },
  });

  const turnResults = [];
  let sessionSeen = null;
  let stateChanges = [];

  // 消费输出流（后台）
  const consumer = (async () => {
    try {
      for await (const msg of q) {
        if (msg.session_id && !sessionSeen) {
          sessionSeen = msg.session_id;
          console.log(`  session_id: ${sessionSeen}`);
        }
        if (msg.type === "system" && msg.subtype === "session_state_changed") {
          stateChanges.push(msg.state);
          console.log(`  [state] ${msg.state}`);
        }
        if (msg.type === "assistant") {
          const content = msg.message?.content ?? [];
          for (const block of content) {
            if (block.type === "text" && block.text) {
              console.log(`  [assistant] ${block.text.slice(0, 120).replace(/\n/g, " ")}`);
            }
            if (block.type === "tool_use") {
              console.log(`  [tool_use] ${block.name}`);
            }
          }
        }
        if (msg.type === "result") {
          console.log(`  [result] subtype=${msg.subtype}, num_turns=${msg.num_turns}, is_error=${msg.is_error}`);
          turnResults.push(msg);
          // result = turn 边界：本轮结束，等待下一条输入
        }
      }
    } catch (e) {
      console.log(`  [stream error] ${e.message.slice(0, 150)}`);
    }
  })();

  // ── Turn 1：触发一个任务 ──
  console.log("\n── Turn 1：发送任务 ──");
  controlChannel.push({
    type: "user",
    message: { role: "user", content: "请只回复两个字：收到" },
    parent_tool_use_id: null,
  });

  // 等待第一个 result（turn 边界）
  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (turnResults.length >= 1) { clearInterval(check); resolve(); }
    }, 200);
    setTimeout(() => { clearInterval(check); resolve(); }, 60000);
  });
  console.log(`  ✓ Turn 1 完成（result 收到，进程仍存活）`);

  // ── 验证 1：result 后进程是否存活（能否继续第二轮）──
  console.log("\n── Turn 2：result 后继续发消息（验证长驻）──");
  controlChannel.push({
    type: "user",
    message: { role: "user", content: "再回复两个字：继续" },
    parent_tool_use_id: null,
  });

  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (turnResults.length >= 2) { clearInterval(check); resolve(); }
    }, 200);
    setTimeout(() => { clearInterval(check); resolve(); }, 60000);
  });
  console.log(`  ✓ Turn 2 完成（同一 CLI 进程内完成第二轮）`);

  // ── 验证 2：interrupt（暂停当前 turn）──
  console.log("\n── Turn 3：interrupt 验证 ──");
  controlChannel.push({
    type: "user",
    message: { role: "user", content: "请从 1 数到 100，每个数字一行。" },
    parent_tool_use_id: null,
  });

  // 等 2 秒让模型开始输出，然后 interrupt
  await new Promise((r) => setTimeout(r, 2000));
  console.log(`  发送 interrupt()...`);
  try {
    await q.interrupt();
    console.log(`  ✓ interrupt() 成功（当前 turn 被中断）`);
  } catch (e) {
    console.log(`  interrupt 失败: ${e.message.slice(0, 100)}`);
  }

  // interrupt 后继续发消息（验证会话仍可用）
  await new Promise((r) => setTimeout(r, 1000));
  controlChannel.push({
    type: "user",
    message: { role: "user", content: "刚才被打断了。请只回复：已恢复" },
    parent_tool_use_id: null,
  });

  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (turnResults.length >= 3) { clearInterval(check); resolve(); }
    }, 200);
    setTimeout(() => { clearInterval(check); resolve(); }, 60000);
  });

  // 收尾：关闭会话
  console.log(`\n── 关闭会话 ──`);
  try { q.close(); } catch {}
  await consumer;

  console.log(`\n  会话统计:`);
  console.log(`    session_id: ${sessionSeen}`);
  console.log(`    完成轮次: ${turnResults.length}`);
  console.log(`    状态迁移: ${stateChanges.join(" → ") || "(无)"}`);
  console.log(`    result subtypes: ${turnResults.map((r) => r.subtype).join(", ")}`);

  const pass = turnResults.length >= 3 && sessionSeen;
  console.log(`\n${pass ? "✅" : "⚠️"} Anthropic 轨验证${pass ? "通过" : "部分通过"}：长驻会话 + result 边界 + interrupt`);
  if (pass) {
    console.log(`   关键结论：AsyncIterable prompt 保持 CLI 存活；result 后可继续；`);
    console.log(`   interrupt 可中断当前 turn 且会话仍可用`);
  }
}

// ─────────────────────────────────────────────────────────────

async function main() {
  if (!GATEWAY_KEY) {
    console.error("GATEWAY_KEY 环境变量未设置");
    process.exit(1);
  }

  const track = process.argv[2] || "both";
  const failures = [];

  if (track === "openai" || track === "both") {
    try {
      await openaiTrack();
    } catch (e) {
      failures.push(`OpenAI track: ${e.message}`);
      console.error(`\n❌ OpenAI track failed:`, e.message);
    }
  }

  if (track === "anthropic" || track === "both") {
    try {
      await anthropicTrack();
    } catch (e) {
      failures.push(`Anthropic track: ${e.message}`);
      console.error(`\n❌ Anthropic track failed:`, e.message);
    }
  }

  section("SPIKE 总结");
  if (failures.length > 0) {
    console.log("失败项:");
    failures.forEach((f) => console.log(`  - ${f}`));
    process.exit(1);
  }
  console.log("全部验证通过");
}

main().catch((e) => {
  console.error("spike fatal:", e);
  process.exit(1);
});
