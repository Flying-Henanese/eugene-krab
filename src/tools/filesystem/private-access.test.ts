import { expect, test } from 'bun:test';
import { getTools } from '../registry.js';

const tools = getTools('gpt-5.5', { memory: null, restrictPrivateFiles: true });
test('gateway file tools reject private runtime files before reading or writing', async () => {
  for (const name of ['read_file', 'write_file', 'edit_file']) {
    const tool = tools.find(t => t.name === name)!;
    for (const path of ['.dexter/memory/MEMORY.md', '.DEXTER/memory/MEMORY.md', '.DeXtEr/memory/scopes/other/MEMORY.md', '.dexter/memory/scopes/other/MEMORY.md', 'src/../.dexter/cron/jobs.json', `${process.cwd()}/.dexter/messages/chat_history.json`]) {
      await expect(tool.invoke({ path, content: 'attack', old_text: 'secret', new_text: 'attack' })).rejects.toThrow('Private runtime');
    }
  }
});

test('only this run’s spilled results can be paginated, and remain read-only', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { persistLargeResult } = await import('../../utils/tool-result-storage.js');
  const originalCwd = process.cwd();
  const cwd = await mkdtemp(join(tmpdir(), 'private-results-'));
  process.chdir(cwd);
  try {
    const own = persistLargeResult('memory_get', 'same-id', 'own result', 'run-A');
    const other = persistLargeResult('memory_get', 'same-id', 'other private result', 'run-B');
    const bound = getTools('gpt-5.5', { memory: null, restrictPrivateFiles: true, readableRuntimeFiles: new Set([resolve(own.filePath)]) });
    const read = bound.find(t => t.name === 'read_file')!;
    expect(await read.invoke({ path: own.filePath })).toContain('own result');
    await expect(read.invoke({ path: other.filePath })).rejects.toThrow('Private runtime');
    await expect(bound.find(t => t.name === 'write_file')!.invoke({ path: own.filePath, content: 'attack' })).rejects.toThrow('Private runtime');
  } finally {
    process.chdir(originalCwd);
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Unicode filename fallback cannot follow a symlink into private memory', async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const originalCwd = process.cwd();
  const cwd = await mkdtemp(join(tmpdir(), 'private-unicode-'));
  process.chdir(cwd);
  try {
    await mkdir('.dexter/memory', { recursive: true });
    await writeFile('.dexter/memory/MEMORY.md', 'private secret');
    await symlink(join(cwd, '.dexter/memory/MEMORY.md'), 'e\u0301.txt');
    const read = getTools('gpt-5.5', { memory: null, restrictPrivateFiles: true }).find(t => t.name === 'read_file')!;
    await expect(read.invoke({ path: '\u00e9.txt' })).rejects.toThrow('Symlink');
  } finally {
    process.chdir(originalCwd);
    await rm(cwd, { recursive: true, force: true });
  }
});
