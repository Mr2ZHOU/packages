/**
 * smoke：装配层双后端行为一致性（host-dual-mode tasks 2.4）。
 *
 * 同一组 domain handlers 分别装配到 IpcTransportServer（fake-ipc 桩）
 * 与 ProxyAgentServer，断言 invoke 路由结果一致。
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostAssembly } from "./host-assembly.js";
import { processDomain, builtinDomainsFromContext, fileDomain } from "./builtin-domains.js";
import { ApprovalUiBridge, bridgeToPolicyBridge, bridgeToApprovalDecider } from "./approval-bridge.js";
import { buildPlatformContext, resolveDataRootPaths } from "./platform-context.js";
import { WindowScopeRegistry, WorkspaceScopes, stripWindowMetadata, WINDOW_ID_KEY } from "./multi-window.js";
import type { ProcessManager, ProcessHandle } from "@zero/agent-tools-core";

// ── 最小 ProcessManager 桩 ──

function fakeProcessManager(): ProcessManager {
  const handles = new Map<string, ProcessHandle>();
  let next = 1;
  return {
    async spawn(spec) {
      const id = `p-${next++}`;
      const handle = {
        id,
        pid: 1000 + next,
        stdout: (async function* () {})(),
        stderr: (async function* () {})(),
        wait: async () => ({ exitCode: 0 }),
        kill: async () => {},
        onExit: () => () => {},
      } as unknown as ProcessHandle;
      handles.set(id, handle);
      return handle;
    },
    get: (id) => handles.get(id) ?? null,
    list: () => [...handles.values()],
    kill: async () => {},
    killAll: async () => {},
  };
}

async function main(): Promise<void> {
  // ── 1. 注册 + listDomains ──
  const host = new HostAssembly();
  host.register(processDomain(fakeProcessManager()));
  assert.deepEqual(host.listDomains(), ["process"]);

  // ── 2. IPC 后端装配（经 ServerRegistrar 形状桩）──
  const ipcInvokes = new Map<string, (params: unknown) => Promise<unknown>>();
  host.attachToIpc({
    registerInvokeHandler: (domain, action, handler) => {
      ipcInvokes.set(`${domain}:${action}`, handler);
    },
    registerStreamHandler: () => {},
  });
  assert.ok(ipcInvokes.has("process:spawn"), "ipc invoke registered");
  const spawned = await ipcInvokes.get("process:spawn")!({ cmd: "node", args: ["-v"] });
  assert.ok((spawned as ProcessHandle).id.startsWith("p-"), "ipc spawn routed");

  // ── 3. proxy 后端装配（__route 信封拆包）──
  let proxyInvoke: ((params: unknown) => Promise<unknown>) | undefined;
  host.attachToProxy({ onInvoke: (h) => { proxyInvoke = h; } });
  assert.ok(proxyInvoke, "proxy invoke attached");
  const spawned2 = await proxyInvoke!({
    __route: { domain: "process", action: "spawn" },
    args: { cmd: "node", args: ["-v"] },
  });
  assert.ok((spawned2 as ProcessHandle).id.startsWith("p-"), "proxy spawn routed");

  // ── 4. 路由错误语义 ──
  await assert.rejects(
    () => proxyInvoke!({ __route: { domain: "nope", action: "x" }, args: {} }),
    /no invoke handler/,
    "unknown route rejected",
  );
  await assert.rejects(
    () => proxyInvoke!({ args: {} }),
    /missing __route/,
    "missing route rejected",
  );

  // ── 5. ApprovalUiBridge：三轨注入 + 超时 deny + decide 投递 + 临时 id 降级 ──
  {
    const bridge = new ApprovalUiBridge({ timeoutMs: null });
    const pending = bridge.ask({ operation: "wait", risk: "medium", correlation: { track: "tool", id: "wait" } });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(bridge.pendingCount, 1, "unlimited approval remains pending");
    assert.ok(bridge.decide("wait", "allow"));
    assert.equal(await pending, "allow");
  }
  {
    const auditEvents: Array<{ kind: string; correlation?: Record<string, string> }> = [];
    const bridge = new ApprovalUiBridge({ timeoutMs: 200, audit: { emit: (e) => { auditEvents.push(e as never); } } });

    // 三轨适配器类型兼容（编译期即验证，运行时再走一遍）
    const asPolicyBridge = bridgeToPolicyBridge(bridge);
    const asDecider = bridgeToApprovalDecider(bridge);

    // decide 投递路径（correlation 匹配）
    const askPromise = asDecider({ operation: "task.run", risk: "medium", description: "deploy", correlation: { track: "task", id: "plan-1:step-2" } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(bridge.pendingCount, 1, "pending registered");
    assert.ok(bridge.decide("plan-1:step-2", "allow"), "decide matched");
    assert.equal(await askPromise, "allow", "decide allow delivered");

    // 超时 deny（fail-closed）
    const t0 = Date.now();
    const verdict = await asPolicyBridge({ operation: "shell.exec", risk: "high", reason: "rm -rf", toolName: "shell", input: {} });
    assert.equal(verdict, "deny", "timeout deny");
    assert.ok(Date.now() - t0 >= 180, "timeout honored");
    assert.equal(bridge.pendingCount, 0, "pending cleared after timeout");

    // 缺 correlation → 临时 id 降级，审计不断链
    const v2 = await asPolicyBridge({ operation: "file.write", risk: "low", reason: "x", toolName: "fs", input: {} });
    assert.equal(v2, "deny");
    const kinds = auditEvents.map((e) => e.kind);
    assert.ok(kinds.includes("approval.requested") && kinds.includes("approval.decided"), "audit emitted");
    assert.equal(auditEvents.length, 6, "3 asks × (requested+decided)");

    // denyAll 兜底
    const p3 = bridge.ask({ operation: "x", risk: "low", correlation: { track: "workflow", id: "wf:1" } });
    await new Promise((r) => setTimeout(r, 10));
    bridge.denyAll();
    assert.equal(await p3, "deny", "denyAll fail-closed");
  }

  // ── 6. PlatformContext：dataRoot 推导 + 组合根构建 + builtinDomainsFromContext ──
  {
    // 推导表断言（spec：dataRoot 推导）
    const paths = resolveDataRootPaths("/tmp/x");
    assert.equal(paths.secrets, "/tmp/x/secrets.enc");
    assert.equal(paths.knowledge, join("/tmp/x", "knowledge", "kb.sqlite"));
    assert.equal(paths.memory, join("/tmp/x", "memory", "memory.json"));
    assert.equal(paths.connectors, "/tmp/x/connectors");
    assert.equal(paths.models, join("/tmp/x", "models", "health.json"));
    assert.equal(paths.observability, join("/tmp/x", "observability", "events.sqlite"));

    // 组合根构建（临时 dataRoot；machineId 注入避免容器派生源缺失）
    const dataRoot = mkdtempSync(join(tmpdir(), "host-ctx-"));
    try {
      const ctx = buildPlatformContext({ dataRoot, machineId: "smoke-machine" });
      assert.equal(ctx.dataRoot, dataRoot);
      // secrets 路径落在 dataRoot 下
      const secretsPath = (ctx.secrets as unknown as { filePath: string }).filePath;
      assert.equal(secretsPath, join(dataRoot, "secrets.enc"), "secrets under dataRoot");

      // builtinDomainsFromContext：平台四域断言（file domain 由产品壳注册——
      // ctx 无文件原语，此处断言三域 + fileDomain 独立可注册）
      const host2 = new HostAssembly();
      for (const d of builtinDomainsFromContext(ctx)) host2.register(d);
      host2.register(fileDomain({
        list: async () => [],
        read: async () => "",
        write: async () => {},
      }));
      const domains = host2.listDomains();
      for (const d of ["process", "terminal", "secrets", "file"]) {
        assert.ok(domains.includes(d), `domain ${d} registered`);
      }

      // 缺省路径不受影响（无 dataRoot → store 自身缺省）
      const ctx2 = buildPlatformContext({ machineId: "smoke-machine" });
      assert.equal(ctx2.dataRoot, null);
      const secretsPath2 = (ctx2.secrets as unknown as { filePath: string }).filePath;
      assert.ok(secretsPath2.includes(".zero"), "default secrets path preserved");

      // secretStore override（zero-host-shell tasks 2.3）：注入实例被采用，
      // redactor 快照源跟随（get 走 override；缺省构建被跳过）
      const overrideCalls: string[] = [];
      const overrideStore: import("@zero/agent-secrets").SecretStore = {
        get: async (ref) => {
          overrideCalls.push(`get:${ref.key}`);
          return { ref, value: `override:${ref.key}`, updatedAt: new Date().toISOString() };
        },
        set: async (ref, value) => {
          overrideCalls.push(`set:${ref.key}=${value}`);
        },
        delete: async () => true,
        list: async () => [{ key: "k", scope: "global" }],
        refresh: async () => null,
      };
      const ctx3 = buildPlatformContext({ dataRoot, machineId: "smoke-machine", secretStore: overrideStore });
      const rec = await ctx3.secrets.get({ key: "model.test.key", scope: "global" });
      assert.equal(rec?.value, "override:model.test.key", "secretStore override adopted");
      assert.ok(overrideCalls.includes("get:model.test.key"), "override store actually called");
      // override 时缺省 FileSecretStore 不构建（dataRoot 下 secrets.enc 不落盘）
      assert.ok(!existsSync(join(dataRoot, "secrets.enc")), "default FileSecretStore skipped when override present");
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }

  // ── 7. 多窗口：__windowId 剥离 + ownership 清理 + workspace refcount ──
  {
    // 元数据剥离：handler 收到纯业务参数
    const stripped = stripWindowMetadata({ terminalId: "t-1", [WINDOW_ID_KEY]: "w-1" });
    assert.deepEqual(stripped.params, { terminalId: "t-1" });
    assert.equal(stripped.windowId, "w-1");
    const noMeta = stripWindowMetadata({ terminalId: "t-2" });
    assert.equal(noMeta.windowId, undefined);

    // ownership 记账 + 窗口关闭清理（best-effort）
    const scopes = new WindowScopeRegistry();
    const disposed: string[] = [];
    scopes.track("term-1", "w-1", () => { disposed.push("term-1"); });
    scopes.track("term-2", "w-1", () => { disposed.push("term-2"); });
    scopes.track("term-3", "w-2", () => { disposed.push("term-3"); });
    assert.equal(scopes.ownerOf("term-1"), "w-1");
    assert.equal(scopes.countFor("w-1"), 2);
    // 资源自身释放 → untrack
    scopes.untrack("term-2");
    assert.equal(scopes.countFor("w-1"), 1);
    // 窗口关闭 → 清理该窗资源，其他窗不受影响
    const released = await scopes.releaseWindow("w-1");
    assert.deepEqual(released, ["term-1"]);
    assert.equal(scopes.countFor("w-1"), 0);
    assert.equal(scopes.countFor("w-2"), 1);

    // workspace refcount：共享 + 归零 dispose
    const ws = new WorkspaceScopes();
    let created = 0;
    let disposedRoot = "";
    await ws.acquire("root-a", () => { created++; });
    ws.registerDisposer("root-a", () => { disposedRoot = "root-a"; });
    await ws.acquire("root-a"); // 第二个窗口（refcount=2）
    assert.equal(ws.count("root-a"), 2);
    assert.equal(created, 1, "onFirst only once");
    assert.equal(await ws.release("root-a"), 1, "still alive");
    assert.equal(disposedRoot, "", "not disposed while refcount>0");
    assert.equal(await ws.release("root-a"), 0, "released to zero");
    assert.equal(disposedRoot, "root-a", "disposed on last release");
  }

  console.log("host-core smoke ok: dual-backend routing consistent");
}

void main().catch((error) => {
  console.error("host-core smoke failed:", error);
  process.exit(1);
});
