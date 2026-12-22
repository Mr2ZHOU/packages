import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRunner } from "@zero/agent-types";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";
import type { OrchestratorRole } from "../role-contract.js";
const chief: OrchestratorRole = { name:"chief", displayName:"Chief", description:"", persona:"", tools:[], skills:[], rules:[], canDelegate:true, canBeDelegated:false, canHandoff:[], canAskUser:false };
const worker: OrchestratorRole = { ...chief, name:"worker", canDelegate:false, canBeDelegated:true };
test("role and tool observations preserve parent-child correlation", async () => {
  const agents: Array<{agentRunId:string;parentAgentRunId?:string;roleId:string;status:string}> = [];
  const batchOwners: string[] = [];
  const tools: Array<{agentRunId:string;parentAgentRunId?:string;toolCallId:string;phase:string}> = [];
  const runner: AgentRunner = { name:"fake", async run(opts) {
    const delegate=opts.tools.find(t=>t.name==="delegate");
    if (delegate) { const res=await delegate.execute({role:"worker",task:"inspect"}); assert.equal(res.success,true); }
    else { await opts.toolBatch?.start({round:0,toolCallIds:["tool-1"]}); opts.callbacks.onToolCall("read",{},"tool-1"); opts.callbacks.onToolResult("read",{success:true},"tool-1"); await opts.toolBatch?.complete({round:0,toolCallIds:["tool-1"],results:[],wireMessages:[]}); }
    return {finalText:"done",toolCalls:[]};
  }};
  const orch=new Orchestrator({registry:{getAgent:name=>name==="chief"?chief:name==="worker"?worker:undefined,getAllAgents:()=>[chief,worker]},teamLog:new NoopTeamLog(),defaultMaxRounds:2,runnerFactory:()=>runner,buildToolMap:()=>new Map()});
  await orch.runRole({role:chief,prompt:"go",depth:0,chain:[],agentRunId:"root",toolBatchForAgent:id=>({async start(){batchOwners.push(id)},async complete(){}}),callbacks:{onToken(){},onToolCall(){},onToolResult(){},onAgentStatus:e=>agents.push(e),onToolLifecycle:e=>tools.push(e)}});
  const child=agents.find(e=>e.roleId==="worker" && e.status==="running");
  assert.ok(child); assert.notEqual(child.agentRunId,"root"); assert.equal(child.parentAgentRunId,"root");
  assert.deepEqual(tools.map(e=>[e.agentRunId,e.parentAgentRunId,e.toolCallId,e.phase]),[[child.agentRunId,"root","tool-1","started"],[child.agentRunId,"root","tool-1","finished"]]);
  assert.equal(agents.filter(e=>e.roleId==="worker"&&e.status==="completed").length,1);
});
