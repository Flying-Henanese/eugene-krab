import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from './store.js';
import { createMemoryScopeId } from './scope.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

test('private chats retain their own memory across reopen without importing legacy memory', async () => {
  const base = await mkdtemp(join(tmpdir(), 'memory-scope-'));
  dirs.push(base);
  const legacy = new MemoryStore(base);
  await legacy.ensureDirectoryExists();
  await legacy.appendMemoryFile('MEMORY.md', 'legacy private preference');
  const scopeA = createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId: 'A' });
  const scopeB = createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId: 'B' });
  const a = new MemoryStore(base, scopeA);
  const b = new MemoryStore(base, scopeB);
  expect((await a.loadSessionContext(2000)).text).toBe('');
  await Promise.all([a.appendMemoryFile('MEMORY.md', 'A preference'), b.appendMemoryFile('MEMORY.md', 'B preference')]);
  expect((await new MemoryStore(base, scopeA).loadSessionContext(2000)).text).toContain('A preference');
  expect((await b.loadSessionContext(2000)).text).not.toContain('A preference');
  await expect(a.readMemoryFile(b.getLongTermMemoryPath())).rejects.toThrow();
  await expect(a.writeMemoryFile('../MEMORY.md', 'attack')).rejects.toThrow();
  await writeFile(join(base, 'memory', 'MEMORY.md'), 'legacy retained');
  expect((await a.loadSessionContext(2000)).text).not.toContain('legacy');
});

test('memory scopes reject forged keys, arbitrary files and symbolic-link escapes', async () => {
  const base = await mkdtemp(join(tmpdir(), 'memory-paths-'));
  dirs.push(base);
  expect(() => new MemoryStore(base, '../other')).toThrow('Invalid memory scope');
  const store = new MemoryStore(base, createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId: 'A' }));
  await store.ensureDirectoryExists();
  const { symlink } = await import('node:fs/promises');
  const secret = join(base, 'secret.md');
  await writeFile(secret, 'private secret');
  await symlink(secret, store.getLongTermMemoryPath());
  await expect(store.readMemoryFile('MEMORY.md')).rejects.toThrow('Symlink');
  await expect(store.writeMemoryFile('MEMORY.md', 'attack')).rejects.toThrow('Symlink');
  await expect(store.readMemoryFile('index.sqlite')).rejects.toThrow('managed memory');
});

test('edits, deletes and daily updates never modify another chat or legacy files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'memory-edit-'));
  dirs.push(base);
  const a = new MemoryStore(base, createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId: 'A' }));
  const b = new MemoryStore(base, createMemoryScopeId({ channel: 'feishu', accountId: 'acct', chatId: 'B' }));
  await Promise.all([a.appendMemoryFile('MEMORY.md', 'shared word'), b.appendMemoryFile('MEMORY.md', 'shared word')]);
  expect(await a.editInMemoryFile('MEMORY.md', 'shared word', 'updated A')).toBe(true);
  await a.deleteFromMemoryFile('MEMORY.md', 'updated A');
  expect(await a.readMemoryFile('MEMORY.md')).toBe('');
  expect(await b.readMemoryFile('MEMORY.md')).toBe('shared word');
  await a.appendMemoryFile('2026-11-16.md', 'A daily fact');
  expect(await b.readMemoryFile('2026-11-16.md')).toBe('');
});
