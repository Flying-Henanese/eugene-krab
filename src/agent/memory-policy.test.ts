import { expect, test } from 'bun:test';
import { resolveAgentMemory } from './memory-policy.js';
import { getTools } from '../tools/registry.js';

const caller = { channel: 'feishu', accountId: 'acct', chatId: 'A', agentId: 'agent' } as const;

test('scheduled and unidentified gateway runs cannot obtain private memory tools', () => {
  for (const config of [
    { channel: 'feishu' },
    { channel: 'whatsapp' },
    { channel: 'feishu', memoryEnabled: false, toolContext: { scheduledTaskCaller: caller } },
    { toolContext: { memory: null, restrictPrivateFiles: true } },
  ]) {
    const memory = resolveAgentMemory(config);
    expect(memory).toBeNull();
    expect(getTools('gpt-5.5', { memory }).some(t => t.name.startsWith('memory_'))).toBe(false);
  }
});

test('CLI compatibility stays explicit and an invalid chat never falls back to legacy memory', () => {
  expect(resolveAgentMemory({ channel: 'cli' })).toBeUndefined();
  expect(() => resolveAgentMemory({ channel: 'feishu', toolContext: { scheduledTaskCaller: { ...caller, chatId: '' } } })).toThrow();
});
