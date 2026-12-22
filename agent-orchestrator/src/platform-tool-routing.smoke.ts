/**
 * platformToolRoutingHint smoke tests
 * Run: npx tsx packages/agent-orchestrator/src/platform-tool-routing.smoke.ts
 */
import { platformToolRoutingHint } from './platform-tool-routing.js';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function testNoPlatformIdentifiers(): void {
  const toolSets: string[][] = [
    ['list_directory', 'glob', 'grep', 'file_read', 'shell_exec', 'vault_read', 'vault_write'],
    ['workspace_list', 'workspace_glob', 'workspace_read', 'shell_exec'],
    ['list_directory', 'glob', 'grep', 'file_read', 'file_edit', 'file_write', 'shell_exec'],
    ['vault_read', 'vault_search', 'vault_list'],
  ];

  for (const tools of toolSets) {
    const hint = platformToolRoutingHint(tools);
    assert(!/PowerShell/i.test(hint), 'hint must not mention PowerShell');
    assert(!/\bbash\b/i.test(hint), 'hint must not mention bash');
    assert(!/Windows/i.test(hint), 'hint must not mention Windows');
    assert(!/Linux/i.test(hint), 'hint must not mention Linux');
  }
}

function testRoutingContent(): void {
  const hint1 = platformToolRoutingHint(['list_directory', 'glob', 'grep', 'shell_exec']);
  assert(hint1.includes('list_directory'), 'hint includes list_directory');
  assert(hint1.includes('shell_exec'), 'hint includes shell_exec');
  assert(hint1.includes('npm') || hint1.includes('git'), 'hint mentions process commands');

  const hint2 = platformToolRoutingHint(['vault_read', 'vault_search']);
  assert(hint2.includes('vault'), 'hint mentions vault');

  const hint3 = platformToolRoutingHint(['workspace_list', 'workspace_glob', 'workspace_read']);
  assert(hint3.includes('workspace'), 'hint mentions workspace');
}

try {
  testNoPlatformIdentifiers();
  console.log('7.8 platformToolRoutingHint no platform identifiers: OK');

  testRoutingContent();
  console.log('platformToolRoutingHint content: OK');

  console.log('platform-tool-routing.smoke: all passed');
} catch (e) {
  console.error(e);
  process.exit(1);
}
