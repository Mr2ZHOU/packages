/** Select complete past turns, or a complete in-progress tool sequence when needed. */
export function selectCompactionBoundary(messages: readonly Record<string, unknown>[]): {prefix:Record<string, unknown>[]; tail:Record<string, unknown>[]} | null {
  let lastUser = -1;
  for (let index=messages.length-1; index>=0; index--) if (messages[index].role === "user") { lastUser=index; break; }
  const compactCurrent = lastUser >= 0 && messages.slice(lastUser + 1).some(message => message.role === "tool");
  if (lastUser < 0 || (lastUser === 0 && !compactCurrent)) return null;
  const prefix=compactCurrent ? messages : messages.slice(0,lastUser), tail=compactCurrent ? [] : messages.slice(lastUser);
  const calls=new Set<string>(), results=new Set<string>();
  for (const message of prefix) {
    if (message.role==="assistant" && Array.isArray(message.tool_calls)) for (const call of message.tool_calls) {
      if (!call || typeof call!=="object" || typeof (call as {id?:unknown}).id!=="string") return null;
      const id=(call as {id:string}).id; if(calls.has(id))return null; calls.add(id);
    }
    if (message.role==="tool") {if(typeof message.tool_call_id!=="string" || !calls.has(message.tool_call_id) || results.has(message.tool_call_id))return null; results.add(message.tool_call_id);}
  }
  if(calls.size!==results.size || [...calls].some(id=>!results.has(id)))return null;
  return {prefix:[...prefix],tail:[...tail]};
}
