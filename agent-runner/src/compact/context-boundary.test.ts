import { test } from "node:test";
import assert from "node:assert/strict";
import { selectCompactionBoundary } from "./context-boundary.js";

test("compaction keeps complete tool batches together, including the current turn",()=>{
  const messages=[{role:"user",content:"old"},{role:"assistant",tool_calls:[{id:"t1"}]},{role:"tool",tool_call_id:"t1",content:"result"},{role:"assistant",content:"done"},{role:"user",content:"current"},{role:"assistant",tool_calls:[{id:"t2"}]},{role:"tool",tool_call_id:"t2",content:"result"}];
  const result=selectCompactionBoundary(messages)!;
  assert.deepEqual(result.prefix,messages);assert.deepEqual(result.tail,[]);
});
test("incomplete tool batches and a lone current turn cannot be compacted",()=>{
  assert.equal(selectCompactionBoundary([{role:"user",content:"new"}]),null);
  assert.equal(selectCompactionBoundary([{role:"assistant",tool_calls:[{id:"t"}]},{role:"user",content:"new"}]),null);
  assert.equal(selectCompactionBoundary([{role:"tool",tool_call_id:"t",content:"bad"},{role:"user",content:"new"}]),null);
  const image={type:"image_url",image_url:{url:"data:image/png;base64,AA=="}};
  assert.deepEqual(selectCompactionBoundary([{role:"user",content:[image]},{role:"user",content:"new"}])?.prefix[0].content,[image]);
});
test("a complete in-progress tool sequence can be summarized without breaking tool pairs",()=>{
  const messages=[{role:"user",content:"current request"},{role:"assistant",tool_calls:[{id:"t"}]},{role:"tool",tool_call_id:"t",content:"result"}];
  assert.deepEqual(selectCompactionBoundary(messages),{prefix:messages,tail:[]});
  assert.equal(selectCompactionBoundary([...messages,{role:"assistant",tool_calls:[{id:"pending"}]}]),null);
});
test("keepRecentToolBatches preserves the latest completed tool batch in tail when multiple batches exist",()=>{
  const b1=[{role:"assistant",tool_calls:[{id:"t1"}]},{role:"tool",tool_call_id:"t1",content:"r1"}];
  const b2=[{role:"assistant",tool_calls:[{id:"t2"}]},{role:"tool",tool_call_id:"t2",content:"r2"}];
  const b3=[{role:"assistant",tool_calls:[{id:"t3"}]},{role:"tool",tool_call_id:"t3",content:"r3"}];
  const singleTurn=[{role:"user",content:"goal"},...b1,...b2,...b3];
  const res=selectCompactionBoundary(singleTurn,{keepRecentToolBatches:1})!;
  assert.deepEqual(res.prefix,[{role:"user",content:"goal"},...b1,...b2]);
  assert.deepEqual(res.tail,b3);

  // When only 1 batch exists in the first turn, fall back to tail=[] so compaction still makes progress.
  const oneBatch=[{role:"user",content:"goal"},...b1];
  assert.deepEqual(selectCompactionBoundary(oneBatch,{keepRecentToolBatches:1}),{prefix:oneBatch,tail:[]});

  // When prior turns exist and the current turn has 1 batch, compact prior turns first and keep current turn intact.
  const multiTurn=[{role:"user",content:"old"},{role:"assistant",content:"old ans"},{role:"user",content:"goal"},...b1];
  assert.deepEqual(selectCompactionBoundary(multiTurn,{keepRecentToolBatches:1}),{
    prefix:[{role:"user",content:"old"},{role:"assistant",content:"old ans"}],
    tail:[{role:"user",content:"goal"},...b1],
  });
});

test("shouldDropTail rolls poisoned or duplicate latest tool batch into prefix with tail=[]",()=>{
  const b1=[{role:"assistant",tool_calls:[{id:"t1"}]},{role:"tool",tool_call_id:"t1",content:"r1"}];
  const b2=[{role:"assistant",tool_calls:[{id:"t2"}]},{role:"tool",tool_call_id:"t2",content:"r2"}];
  const singleTurn=[{role:"user",content:"goal"},...b1,...b2];
  const dropped=selectCompactionBoundary(singleTurn,{
    keepRecentToolBatches:1,
    shouldDropTail:(tail)=>tail.some(m=>m.role==="tool" && m.tool_call_id==="t2"),
  })!;
  assert.deepEqual(dropped,{prefix:singleTurn,tail:[]});
});
