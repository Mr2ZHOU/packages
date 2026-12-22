import { InMemoryAskUserResolver } from "./index.js";
import { DefaultApprovalPolicy, InMemoryApprovalBridge } from "./index.js";

const resolver = new InMemoryAskUserResolver();
const pending = resolver.ask({ question: "continue?", expiresAt: Date.now() + 1000 });
const requestId = resolver.pendingIds()[0];
if (!requestId || !resolver.resolve(requestId, "yes")) throw new Error("question did not resolve");
void pending.then((answer) => {
  if (answer.status !== "answered" || answer.value !== "yes") throw new Error("answer mismatch");
});

const policy = new DefaultApprovalPolicy({ shell: "none", "file-read": "none", "file-write": "none", browser: "none", delegation: "none" });
if (policy.evaluate("shell", "low").decision !== "allow") throw new Error("low-risk none policy should allow");
if (policy.evaluate("shell", "high").decision !== "prompt") throw new Error("high-risk operation must prompt");
if (policy.evaluate("shell", "critical").decision !== "deny") throw new Error("critical operation must be denied");

const approvals = new InMemoryApprovalBridge();
const approval = approvals.request({ requestId: "approval-1", operation: "shell", risk: "high", description: "smoke" });
if (!approvals.resolve("approval-1", "allow") || await approval !== "allow") throw new Error("approval bridge failed");
