import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as llm from '../model/llm.js';
import { runAgentForMessage, enqueueForSession } from './agent-runner.js';
import { MemoryStore } from '../memory/store.js';
import { createMemoryScopeId } from '../memory/scope.js';
import { runMemoryFlush } from '../memory/flush.js';

// Existing controller tests replace Agent with a process-wide module mock.
// Exercise the real gateway/Agent chain in a fresh process, regardless of suite order.
if (process.env.EUGENE_MEMORY_TEST_CHILD !== '1') {
  test('gateway memory integration runs against the real Agent in an isolated process', async () => {
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, EUGENE_MEMORY_TEST_CHILD: '1' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(exitCode, stdout + stderr).toBe(0);
  }, 15_000);
} else {
const originalCwd = process.cwd();
let cwd: string;
const requests: Array<{ system: string; tools: string[] }> = [];
const restorers: Array<() => void> = [];

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'gateway-memory-'));
  process.chdir(cwd);
  await mkdir('.dexter', { recursive: true });
  await writeFile('.dexter/settings.json', JSON.stringify({ memory: { embeddingProvider: 'none' } }));
  requests.length = 0;
  const summary = spyOn(llm, 'callLlm').mockResolvedValue({ response: 'stable flush fact' });
  const blocking = spyOn(llm, 'callLlmWithMessages').mockRejectedValue(new Error('Unexpected stream fallback'));
  const stream = spyOn(llm, 'streamLlmWithMessages').mockImplementation(async function* (messages: BaseMessage[], options = {}) {
    requests.push({ system: String(messages[0]?.content), tools: options.tools?.map(tool => tool.name) ?? [] });
    const last = messages.findLast(message => message.getType() === 'tool');
    if (last) {
      yield new AIMessageChunk({ content: String(last.content) });
      return;
    }
    const query = String(messages.findLast(message => message.getType() === 'human')?.content);
    if (query === 'delegate') {
      yield new AIMessageChunk({ content: '', tool_calls: [{ id: 'delegate', name: 'spawn_subagent', args: { description: 'Check memory access', task: 'probe', subagent_type: 'general-purpose' }, type: 'tool_call' }] });
      return;
    }
    if (query === 'probe') {
      yield new AIMessageChunk({ content: '', tool_calls: [
        { id: 'memory-probe', name: 'memory_get', args: { path: 'MEMORY.md' }, type: 'tool_call' },
        { id: 'file-probe', name: 'read_file', args: { path: '.dexter/memory/MEMORY.md' }, type: 'tool_call' },
      ] });
      return;
    }
    yield new AIMessageChunk({
      content: '',
      tool_calls: [{ id: 'same-call-id', name: query.startsWith('save ') ? 'memory_update' : 'memory_get', args: query.startsWith('save ') ? { content: query.slice(5) } : { path: 'MEMORY.md' }, type: 'tool_call' }],
    });
  });
  restorers.push(() => stream.mockRestore(), () => summary.mockRestore(), () => blocking.mockRestore());
});
afterEach(async () => {
  for (const restore of restorers.splice(0)) restore();
  process.chdir(originalCwd);
  await rm(cwd, { recursive: true, force: true });
});

function request(chatId: string, query: string) {
  return {
    sessionKey: `${cwd}:${chatId}`, query, model: 'gpt-5.5', modelProvider: 'openai', channel: 'feishu',
    toolContext: { scheduledTaskCaller: { channel: 'feishu', accountId: 'acct', chatId, agentId: 'agent' } as const },
  };
}

test('gateway chats isolate tools and prompt recall through interleaved runs and late queued follow-ups', async () => {
  await Promise.all([
    runAgentForMessage(request('A', 'save amber otter')),
    runAgentForMessage(request('B', 'save violet heron')),
  ]);
  let queued = false;
  await runAgentForMessage({ ...request('A', 'read'), onEvent: event => {
    if (event.type === 'done' && !queued) {
      queued = true;
      enqueueForSession(`${cwd}:A`, 'gpt-5.5', 'save copper fox');
    }
  } });
  const a = await runAgentForMessage(request('A', 'read'));
  const b = await runAgentForMessage(request('B', 'read'));
  expect(a).toContain('amber otter');
  expect(a).toContain('copper fox');
  expect(a).not.toContain('violet heron');
  expect(b).toContain('violet heron');
  expect(b).not.toContain('amber otter');
  expect(b).not.toContain('copper fox');
  expect(requests.some(req => req.system.includes('amber otter') && req.system.includes('violet heron'))).toBe(false);
});

test('a restarted process reads only the memory of each Feishu private chat', async () => {
  await Promise.all([
    runAgentForMessage(request('A', 'save amber otter')),
    runAgentForMessage(request('B', 'save violet heron')),
  ]);
  const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', `
    import { MemoryManager } from ${JSON.stringify(new URL('../memory/index.ts', import.meta.url).pathname)};
    import { createMemoryScopeId } from ${JSON.stringify(new URL('../memory/scope.ts', import.meta.url).pathname)};
    const results = [];
    for (const chatId of ['A', 'B']) {
      const memory = MemoryManager.createScoped(createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId }));
      try { results.push((await memory.loadSessionContext()).text); } finally { await memory.close(); }
    }
    process.stdout.write(JSON.stringify(results));
  `], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(exitCode, stderr).toBe(0);
  const [chatA, chatB] = JSON.parse(stdout) as [string, string];
  expect(chatA).toContain('amber otter');
  expect(chatA).not.toContain('violet heron');
  expect(chatB).toContain('violet heron');
  expect(chatB).not.toContain('amber otter');
});

test('the turn callback sees consumed message IDs and a separate final answer for late follow-ups', async () => {
  const first = request('A', 'save amber otter');
  const turns: Array<{ ids: Array<string | undefined>; completed: boolean; answer: string }> = [];
  let queued = false;
  await runAgentForMessage({ ...first, messageId: 'first', onEvent: event => {
    if (event.type === 'tool_start' && !queued) {
      queued = true;
      enqueueForSession(first.sessionKey, first.model, '请保留单位', 'next', 'mid-turn');
    }
  }, onTurnComplete: turn => {
    turns.push({ ids: turn.messages.map(message => message.id), completed: turn.completed, answer: turn.answer });
    if (turns.length === 1) enqueueForSession(first.sessionKey, first.model, 'save copper fox', 'next', 'late');
  } });
  expect(turns.map(({ ids, completed }) => ({ ids, completed }))).toEqual([
    { ids: ['first', 'mid-turn'], completed: true }, { ids: ['late'], completed: true },
  ]);
  expect(turns[0]?.answer).not.toBe(turns[1]?.answer);
  const outcomes: boolean[] = [];
  await runAgentForMessage({ ...request('B', 'save violet heron'), maxIterations: 1, messageId: 'exhausted',
    onTurnComplete: turn => { outcomes.push(turn.completed); },
  });
  expect(outcomes).toEqual([false]);
});

test('scheduled and unidentified runs reject memory calls and never load shared private context', async () => {
  const legacy = new MemoryStore();
  await legacy.ensureDirectoryExists();
  await legacy.appendMemoryFile('MEMORY.md', 'legacy private secret');
  await runAgentForMessage(request('A', 'save amber otter'));
  requests.length = 0;
  const scheduled = await runAgentForMessage({ ...request('A', 'read'), isolatedSession: true });
  const unidentified = await runAgentForMessage({ ...request('A', 'read'), sessionKey: 'unidentified', toolContext: undefined });
  expect(scheduled).not.toContain('amber otter');
  expect(unidentified).not.toContain('legacy private secret');
  for (const req of requests) {
    expect(req.tools.some(name => name.startsWith('memory_'))).toBe(false);
    expect(req.tools).not.toContain('browser');
    expect(req.tools).not.toContain('heartbeat');
    expect(req.tools).not.toContain('bash');
    expect(req.system).not.toContain('legacy private secret');
    expect(req.system).not.toContain('amber otter');
  }
  expect(await readFile(legacy.getLongTermMemoryPath(), 'utf8')).toBe('legacy private secret');
});

test('automatic flush writes into the run’s scope, never the legacy or another chat', async () => {
  const { MemoryManager } = await import('../memory/index.js');
  const a = MemoryManager.createScoped(createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId: 'A' }));
  const b = MemoryManager.createScoped(createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId: 'B' }));
  try {
    await runMemoryFlush({ model: 'gpt-5.5', query: 'remember', systemPrompt: '', toolResults: '', memory: a });
    expect((await a.loadSessionContext()).text).toContain('stable flush fact');
    expect((await b.loadSessionContext()).text).not.toContain('stable flush fact');
    expect((await new MemoryStore().loadSessionContext(2000)).text).not.toContain('stable flush fact');
  } finally { await Promise.all([a.close(), b.close()]); }
});


test('delegation cannot restore global memory tools or generic file access to private state', async () => {
  const legacy = new MemoryStore();
  await legacy.ensureDirectoryExists();
  await legacy.appendMemoryFile('MEMORY.md', 'legacy private secret');
  const result = await runAgentForMessage(request('A', 'delegate'));
  expect(result).toContain('Private runtime');
  expect(result).not.toContain('legacy private secret');
  const childRequests = requests.filter(req => req.system.includes('You are a subagent'));
  expect(childRequests.length).toBeGreaterThan(0);
  for (const req of childRequests) {
    expect(req.tools).not.toContain('memory_get');
    expect(req.tools).not.toContain('memory_search');
    expect(req.tools).not.toContain('bash');
  }
});

test('global memory disable also removes scoped tools and context loading', async () => {
  await runAgentForMessage(request('A', 'save amber otter'));
  await writeFile('.dexter/settings.json', JSON.stringify({ memory: { enabled: false, embeddingProvider: 'none' } }));
  requests.length = 0;
  const result = await runAgentForMessage(request('A', 'read'));
  expect(result).not.toContain('amber otter');
  for (const req of requests) {
    expect(req.system).not.toContain('amber otter');
    expect(req.tools).not.toContain('memory_get');
  }
});

}
