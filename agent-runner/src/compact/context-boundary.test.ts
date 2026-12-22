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
