import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManager } from '../../memory/index.js';
import { createMemoryScopeId } from '../../memory/scope.js';
import { getTools } from '../registry.js';

const managers: MemoryManager[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

test('chat tools write, recall and search only their own persistent scope', async () => {
  const base = await mkdtemp(join(tmpdir(), 'memory-tools-'));
  dirs.push(base);
  await mkdir(join(base, 'messages'));
  await writeFile(join(base, 'messages', 'chat_history.json'), JSON.stringify({ messages: [{ userMessage: 'legacy private history', agentResponse: 'legacy answer', timestamp: '2026-11-16', id: 'legacy' }] }));
  const scope = (chatId: string) => createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId });
  const a = MemoryManager.createScoped(scope('A'), base, { embeddingProvider: 'none' });
  const b = MemoryManager.createScoped(scope('B'), base, { embeddingProvider: 'none' });
  managers.push(a, b);
  const toolsA = getTools('gpt-5.5', { memory: a, restrictPrivateFiles: true });
  const toolsB = getTools('gpt-5.5', { memory: b, restrictPrivateFiles: true });
  const tool = (tools: ReturnType<typeof getTools>, name: string) => tools.find(t => t.name === name)!;
  await Promise.all([
    tool(toolsA, 'memory_update').invoke({ content: 'amber otter preference' }),
    tool(toolsB, 'memory_update').invoke({ content: 'violet heron preference' }),
  ]);
  expect(await tool(toolsA, 'memory_get').invoke({ path: 'MEMORY.md' })).toContain('amber otter');
  expect(await tool(toolsB, 'memory_get').invoke({ path: 'MEMORY.md' })).not.toContain('amber otter');
  expect(JSON.stringify(await a.search('amber', { minScore: 0 }))).toContain('amber otter');
  expect(JSON.stringify(await b.search('amber', { minScore: 0 }))).not.toContain('amber otter');
  expect(JSON.stringify(await a.search('legacy', { minScore: 0 }))).not.toContain('legacy private history');
  await a.editMemory('long_term', 'amber otter preference', 'copper fox preference');
  expect(JSON.stringify(await a.search('amber', { minScore: 0 }))).not.toContain('amber otter');
  expect(JSON.stringify(await b.search('violet', { minScore: 0 }))).toContain('violet heron');
  await a.close();
  const reopened = MemoryManager.createScoped(scope('A'), base, { embeddingProvider: 'none' });
  managers.push(reopened);
  expect((await reopened.loadSessionContext()).text).toContain('copper fox');
  await b.sync({ force: true });
  expect((await b.loadSessionContext()).text).not.toContain('amber otter');
});

test('disabled memory cannot be restored with a tool allowlist', () => {
  const tools = getTools('gpt-5.5', { memory: null, restrictPrivateFiles: true }, ['memory_search', 'memory_get', 'memory_update']);
  expect(tools).toHaveLength(0);
});
