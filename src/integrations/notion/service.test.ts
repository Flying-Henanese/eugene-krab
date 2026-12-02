import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotionStore } from './store.js';
import { NotionArchiveService } from './service.js';
import { NotionError, originalHash, ownerFor, type ArchiveCaller, type ResearchRecord, type NotionSession } from './types.js';
import { TestNotionServer } from './testing.js';

const caller: ArchiveCaller = { channel: 'feishu', accountId: 'app', senderId: 'alice', chatId: 'chat-a' };
const tempPaths: string[] = [];
const stores: NotionStore[] = [];
afterEach(() => { stores.splice(0).forEach((s) => s.close()); tempPaths.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })); });

function record(c = caller, id = 'report-1'): ResearchRecord {
  const original = { messages: [{ id: 'm1', text: '分析示例股票' }], answer: '收入为 12.5 亿元，毛利率 30%。' };
  return { schemaVersion: 1, id, owner: ownerFor(c), sourceChat: c.chatId, status: 'completed',
    researchedAt: '2026-11-17T00:00:00+08:00', title: '合成研究', kind: '个股分析', securities: [], sources: [],
    ...original, originalHash: originalHash(original) };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'notion-service-')); tempPaths.push(dir);
  const store = new NotionStore(join(dir, 'archive.sqlite'), Buffer.alloc(32, 7).toString('base64')); stores.push(store);
  const unavailable: NotionSession = { tools: async () => [], call: async () => { throw new Error('must not call remote'); }, close: async () => {} };
  return { store, path: join(dir, 'archive.sqlite'), service: new NotionArchiveService({ store, session: async () => unavailable }) };
}

test('unbound users cannot queue or read another owner’s research', async () => {
  const { service } = setup();
  expect(() => service.save(caller, record())).toThrow('not_enabled');
  expect(() => service.status({ ...caller, senderId: 'bob' }, 'report-1')).toThrow('record_not_found');
});

async function connected(now = Date.now) {
  const { store, path } = setup();
  const remote = new TestNotionServer();
  const service = new NotionArchiveService({ store, session: async () => remote.session(), now });
  store.put('grants', 'grant-a', { id: 'grant-a', owner: ownerFor(caller), chatId: caller.chatId, confirmed: true, workspaceId: 'workspace-a', userId: 'notion-alice' });
  await service.connect(caller, 'grant-a', remote.root());
  await service.initialize(caller);
  return { store, path, service, remote };
}

test('a completed sample is durable, saved once and read live with its manual review intact', async () => {
  const { store, path, service, remote } = await connected();
  const input = record();
  expect(service.save(caller, input).state).toBe('queued');
  expect(service.save(caller, input).state).toBe('queued');
  const resumedStore = new NotionStore(path, Buffer.alloc(32, 7).toString('base64')); stores.push(resumedStore);
  const resumed = new NotionArchiveService({ store: resumedStore, session: async () => remote.session() });
  expect((await resumed.drain(caller))[0]?.state).toBe('saved');
  const read = await resumed.read(caller, input.id);
  expect(read.content).toContain(input.answer);
  remote.pages.get(read.id)!.content += '\n我的个人复盘：继续观察。';
  resumed.retry(caller, input.id);
  await resumed.drain(caller);
  expect((await resumed.read(caller, input.id)).content).toContain('我的个人复盘：继续观察。');
  const list = await resumed.query(caller);
  expect(list.items).toHaveLength(1);
  expect(list.source).toBe('local_app_index');
  expect(() => resumed.save(caller, { ...input, title: '不同报告' })).toThrow('record_id_conflict');
  expect(remote.pages.size).toBe(2);
});

test('captured research survives restart and only its original chat can queue the unchanged report', async () => {
  const { path, service, remote } = await connected();
  const research = service.bindResearch(caller)!;
  const answer = '数据截至 2026-11-16。\n\n| 指标 | 金额 |\n| --- | --- |\n| 营收 | 12.5 亿元 |\n\n[公告](https://example.com/report)';
  research.capture({
    messages: [{ id: 'm1', text: '分析示例股票' }, { id: 'm2', text: '请附表格和来源' }],
    answer,
    completed: true,
    toolCalls: [{ tool: 'a_share_analysis', args: {}, result: JSON.stringify({ data: {
      status: 'ok', stock: { ts_code: '600519.SH', name: '示例股票' },
    } }) }],
  });
  expect(remote.pages.size).toBe(1);
  const reopened = new NotionStore(path, Buffer.alloc(32, 7).toString('base64')); stores.push(reopened);
  const resumed = new NotionArchiveService({ store: reopened, session: async () => remote.session() });
  const bound = resumed.bindResearch(caller)!;
  const latest = bound.latest();
  expect(latest.securities).toEqual([{ market: 'SH', symbol: '600519', name: '示例股票' }]);
  expect(resumed.bindResearch({ ...caller, senderId: 'bob' })).toBeUndefined();
  expect(resumed.bindResearch({ ...caller, chatId: 'chat-b' })).toBeUndefined();
  expect(bound.save(latest.recordId).state).toBe('queued');
  expect(bound.save(latest.recordId).state).toBe('queued');
  expect((await resumed.drain(caller))[0]?.state).toBe('saved');
  expect((await resumed.query(caller, { security: 'SH:600519' })).items).toHaveLength(1);
  const page = await resumed.read(caller, latest.recordId);
  expect(page.content).toMatch(/用户问题 1[\s\S]*分析示例股票[\s\S]*用户问题 2[\s\S]*请附表格和来源[\s\S]*完整回答/);
  expect(page.content).toContain('| 营收 | 12.5 亿元 |');
  expect(page.content).toContain('[公告](https://example.com/report)');
});

test('an incomplete recent research request does not select an older report implicitly', async () => {
  const { service } = await connected();
  const bound = service.bindResearch(caller)!;
  const submit = (id: string, answer: string, completed: boolean) => bound.capture({
    messages: [{ id, text: '分析股票 600519.SH' }], completed, answer, toolCalls: [],
  });
  submit('first', '已完成的第一份研究', true);
  const original = bound.latest();
  submit('failed', '模型运行失败', false);
  submit('first', '重新投递的旧研究', true);
  expect(() => bound.latest()).toThrow('latest_research_unavailable');
  expect(bound.recent()).toEqual([original]);
  expect(bound.save(original.recordId).state).toBe('queued');
  await service.pause(caller);
  expect(() => bound.save(original.recordId)).toThrow('not_enabled');
});

test('research capture omits credential-bearing turns and preserves stock identities in comparisons', async () => {
  const { service } = await connected();
  const bound = service.bindResearch(caller)!;
  const compare = { messages: [{ id: 'stocks', text: '比较两家公司的基本面' }], completed: true,
    toolCalls: [], answer: '贵州茅台（600519.SH）和五粮液（000858.SZ）的营收对比。' };
  bound.capture(compare);
  expect(bound.latest().securities).toEqual([
    { market: 'SH', symbol: '600519', name: '600519.SH' }, { market: 'SZ', symbol: '000858', name: '000858.SZ' },
  ]);
  bound.capture({ messages: [{ id: 'index', text: '技术分析 000001.SH' }], completed: true,
    answer: '000001.SH 是上证综指。', toolCalls: [{ tool: 'technical_analysis', args: {}, result: JSON.stringify({
      data: { status: 'ok', asset: { ts_code: '000001.SH', name: '上证指数', type: 'index' } },
    }) }] });
  expect(bound.latest().securities).toEqual([]);
  for (const [index, answer] of ['OPENAI_API_KEY=synthetic_secret_value', '{"api_key":"synthetic_secret_value"}'].entries()) {
    bound.capture({ ...compare, messages: [{ id: `secret-${index}`, text: compare.messages[0]!.text }], answer });
    expect(() => bound.latest()).toThrow('latest_research_unavailable');
  }
  expect(bound.recent()).toHaveLength(2);
});

test('Agent watch status reflects manual Notion edits and a cancelled update cannot replace them', async () => {
  const { service, remote } = await connected();
  service.save(caller, { ...record(), securities: [{ market: 'SH', symbol: '600519', name: '示例股票' }] });
  expect((await service.drain(caller))[0]?.state).toBe('saved');
  const bound = service.bindResearch(caller)!;
  expect(await bound.watchStatus('SH:600519')).toMatchObject({ source: 'notion_live', state: '观察' });
  const stock = [...remote.pages.values()].find(page => page.properties['代码'] === '600519')!;
  stock.properties['关注状态'] = '重点关注';
  expect(await bound.watchStatus('SH:600519')).toMatchObject({ source: 'notion_live', state: '重点关注' });
  const controller = new AbortController();
  remote.pauseAfter = () => controller.abort();
  await expect(bound.setWatchState('SH:600519', '归档', controller.signal)).rejects.toThrow('archive_request_cancelled');
  expect(stock.properties['关注状态']).toBe('重点关注');
});

test('a lost create response reconciles after restart without creating a duplicate', async () => {
  const { service, store, path, remote } = await connected();
  service.save(caller, record());
  remote.failAfter = 'notion-create-pages';
  expect((await service.drain(caller))[0]?.state).toBe('retryable');
  const reopened = new NotionStore(path, Buffer.alloc(32, 7).toString('base64')); stores.push(reopened);
  const resumed = new NotionArchiveService({ store: reopened, session: async () => remote.session() });
  resumed.retry(caller, 'report-1');
  expect((await resumed.drain(caller))[0]?.state).toBe('saved');
  expect(remote.pages.size).toBe(2);
  expect((await resumed.read(caller, 'report-1')).content).toContain('12.5 亿元');
});

test('quota exhaustion during uncertain-write reconciliation never blindly creates a second report', async () => {
  const { service, remote } = await connected();
  service.save(caller, record()); remote.failAfter = 'notion-create-pages';
  await service.drain(caller);
  remote.quota = true; service.retry(caller, 'report-1');
  expect((await service.drain(caller))[0]).toMatchObject({ state: 'needs_repair', code: 'query_quota_exhausted' });
  expect(remote.pages.size).toBe(2);
  remote.quota = false; service.retry(caller, 'report-1');
  expect((await service.drain(caller))[0]?.state).toBe('saved');
});

test('lost append responses preserve manual edits and do not repeat the original answer', async () => {
  const { service, remote } = await connected();
  service.save(caller, record()); remote.failAfter = 'notion-update-page';
  await service.drain(caller);
  const read = await service.read(caller, 'report-1');
  remote.pages.get(read.id)!.content += '\n人工复盘：保留。';
  service.retry(caller, 'report-1'); await service.drain(caller);
  const final = await service.read(caller, 'report-1');
  expect(final.content.match(/分析示例股票/g)).toHaveLength(1);
  expect(final.content).toContain('人工复盘：保留。');
});

test('two owners can save the same security but cannot share the target or read each other', async () => {
  const { service, remote, store } = await connected();
  const bob = { ...caller, senderId: 'bob', chatId: 'chat-b' };
  store.put('grants', 'grant-b', { id: 'grant-b', owner: ownerFor(bob), chatId: bob.chatId, confirmed: true });
  await expect(service.connect(bob, 'grant-b', service.connection(caller)!.root)).rejects.toThrow('target_owned_by_another_user');
  await service.connect(bob, 'grant-b', remote.root()); await service.initialize(bob);
  const security = { market: 'SYNTHETIC', symbol: 'DEMO', name: '合成证券' };
  service.save(caller, { ...record(), securities: [security] });
  service.save(bob, { ...record(bob), securities: [security] });
  expect((await service.drain(caller))[0]?.state).toBe('saved');
  expect((await service.drain(bob))[0]?.state).toBe('saved');
  expect((await service.read(caller, 'report-1')).url).not.toBe((await service.read(bob, 'report-1')).url);
  await expect(service.read({ ...caller, senderId: 'charlie' }, 'report-1')).rejects.toThrow('record_not_found');
  expect(() => service.save(caller, record(bob))).toThrow('record_owner_mismatch');
});

test('pausing during a remote call stops the next write and switching target leaves old jobs paused', async () => {
  const { service, remote } = await connected();
  service.save(caller, record());
  remote.pauseAfter = () => { service.pause(caller); remote.pauseAfter = undefined; };
  expect((await service.drain(caller))[0]?.state).toBe('paused');
  expect(remote.pages.size).toBe(1);
  await service.connect(caller, 'grant-a', remote.root()); await service.initialize(caller);
  expect(() => service.retry(caller, 'report-1')).toThrow('binding_changed');
  expect(service.status(caller, 'report-1').state).toBe('paused');
});

test('initialization recovers a committed database after a lost response', async () => {
  const { store } = setup(); const remote = new TestNotionServer();
  const service = new NotionArchiveService({ store, session: async () => remote.session() });
  store.put('grants', 'grant-a', { id: 'grant-a', owner: ownerFor(caller), chatId: caller.chatId, confirmed: true });
  await service.connect(caller, 'grant-a', remote.root());
  remote.failAfter = 'notion-create-database';
  await expect(service.initialize(caller)).rejects.toThrow('transport_result_unknown');
  await service.initialize(caller); await service.initialize(caller);
  expect(remote.databases.size).toBe(2);
});

test('async task progress survives restart and only final completion reports saved', async () => {
  let now = Date.now();
  const { service, path, remote } = await connected(() => now);
  service.save(caller, record()); remote.asyncCreate = true; remote.taskState = 'pending';
  expect((await service.drain(caller))[0]).toMatchObject({ state: 'retryable', code: 'async_task_pending' });
  const reopened = new NotionStore(path, Buffer.alloc(32, 7).toString('base64')); stores.push(reopened);
  const resumed = new NotionArchiveService({ store: reopened, session: async () => remote.session(), now: () => now });
  expect(await resumed.drain(caller)).toHaveLength(0);
  now += 6000; remote.taskState = 'succeeded';
  expect((await resumed.drain(caller))[0]?.state).toBe('saved');
  expect(remote.pages.size).toBe(2);
});

test('an older report does not roll back the latest stock summary or change personal notes', async () => {
  const { service, remote } = await connected();
  const security = { market: 'SYNTHETIC', symbol: 'DEMO', name: '合成证券' };
  service.save(caller, { ...record(), securities: [security], summary: '较新摘要' });
  await service.drain(caller);
  const stock = [...remote.pages.values()].find((p) => p.properties['名称'] === '合成证券')!;
  stock.properties['个人笔记'] = '人工笔记不可覆盖';
  service.save(caller, { ...record(caller, 'old-report'), securities: [security], summary: '旧摘要', researchedAt: '2026-11-01T00:00:00+08:00' });
  await service.drain(caller);
  expect(stock.properties['最新摘要']).toBe('较新摘要');
  expect(stock.properties['个人笔记']).toBe('人工笔记不可覆盖');
  await service.setWatchState(caller, 'SYNTHETIC:DEMO', '重点关注');
  expect(stock.properties['关注状态']).toBe('重点关注');
});

test('query pagination is owner-scoped and explicitly limited to the application index', async () => {
  const { service } = await connected();
  for (const id of ['one', 'two', 'three']) service.save(caller, record(caller, id));
  await service.drain(caller);
  const first = await service.query(caller, { limit: 2 });
  expect(first.items).toHaveLength(2); expect(first.complete).toBe(false);
  const second = await service.query(caller, { limit: 2, cursor: first.nextCursor });
  expect(second.items).toHaveLength(1); expect(second.complete).toBe(true);
  expect(second.coverage).toBe('records_saved_by_this_application');
});

test('renamed machine fields remain usable and incompatible types stop further writes', async () => {
  const { service, remote } = await connected();
  const analysis = [...remote.databases.values()].find((db) => db.title === '分析记录')!;
  analysis.schema['标题']!.name = '研究标题';
  service.save(caller, record());
  expect((await service.drain(caller))[0]?.state).toBe('saved');
  expect((await service.read(caller, 'report-1')).properties['研究标题']).toBe('合成研究');
  analysis.schema['标题']!.type = 'number';
  service.save(caller, record(caller, 'second'));
  expect((await service.drain(caller))[0]).toMatchObject({ state: 'needs_repair', code: 'schema_needs_repair' });
  expect(remote.pages.size).toBe(2);
});

test('moving a known database or page outside the root blocks reads and writes', async () => {
  const { service, remote } = await connected();
  const stockSecurity = { market: 'SYNTHETIC', symbol: 'DEMO', name: '合成证券' };
  service.save(caller, { ...record(), securities: [stockSecurity] }); await service.drain(caller);
  const report = await service.read(caller, 'report-1');
  remote.pages.get(report.id)!.parent = 'f'.repeat(32);
  await expect(service.read(caller, 'report-1')).rejects.toThrow('resource_outside_target');
  const stocks = [...remote.databases.values()].find((db) => db.title === '关注股票')!;
  stocks.root = remote.root();
  expect(await service.setWatchState(caller, 'SYNTHETIC:DEMO', '归档')).toMatchObject({ syncState: 'needs_repair', code: 'resource_outside_target' });
});

test('write warnings produce an explicit repair state instead of saved success', async () => {
  const { service, remote } = await connected();
  service.save(caller, record()); remote.warnings = true;
  expect((await service.drain(caller))[0]).toMatchObject({ state: 'needs_repair', code: 'remote_warnings_need_review' });
  expect(service.status(caller, 'report-1').url).toBeUndefined();
});

test('resuming the same paused target preserves saved records and pending jobs', async () => {
  const { service } = await connected();
  service.save(caller, record()); await service.drain(caller);
  service.save(caller, record(caller, 'queued'));
  const before = service.connection(caller)!;
  service.pause(caller);
  await service.connect(caller, 'grant-a', before.root);
  expect(service.connection(caller)?.version).toBe(before.version);
  expect((await service.query(caller)).items).toHaveLength(1);
  expect((await service.read(caller, 'report-1')).complete).toBe(true);
  expect((await service.drain(caller))[0]?.state).toBe('saved');
});

test('watch updates wait for durable async completion and retain warnings as repair states', async () => {
  let now = Date.now();
  const { service, remote, path } = await connected(() => now);
  const security = { market: 'SYNTHETIC', symbol: 'DEMO', name: '合成证券' };
  service.save(caller, { ...record(), securities: [security] }); await service.drain(caller);
  remote.asyncUpdate = true;
  expect(await service.setWatchState(caller, 'SYNTHETIC:DEMO', '重点关注')).toMatchObject({ syncState: 'syncing', code: 'async_task_pending' });
  await expect(service.setWatchState(caller, 'SYNTHETIC:DEMO', '归档')).rejects.toThrow('watch_update_pending');
  const reopened = new NotionStore(path, Buffer.alloc(32, 7).toString('base64')); stores.push(reopened);
  const resumed = new NotionArchiveService({ store: reopened, session: async () => remote.session(), now: () => now });
  now += 3000; await resumed.drain(caller);
  expect(resumed.watchStatus(caller, 'SYNTHETIC:DEMO')).toMatchObject({ syncState: 'saved', state: '重点关注' });
  remote.warnings = true;
  expect(await resumed.setWatchState(caller, 'SYNTHETIC:DEMO', '归档')).toMatchObject({ syncState: 'needs_repair', code: 'remote_warnings_need_review' });
});

test('an exact reconciliation query that ignores its filter or truncates is not accepted', async () => {
  const { service, remote } = await connected();
  service.save(caller, record()); await service.drain(caller);
  service.save(caller, record(caller, 'second')); remote.failAfter = 'notion-create-pages';
  await service.drain(caller); remote.ignoreFilter = true; service.retry(caller, 'second');
  expect((await service.drain(caller))[0]?.code).toBe('query_filter_ignored');
  remote.ignoreFilter = false; remote.truncated = true; service.retry(caller, 'second');
  expect((await service.drain(caller))[0]?.state).toBe('needs_repair');
  expect(remote.pages.size).toBe(3);
});

test('invalid original hashes and duplicate securities never enter the durable queue', async () => {
  const { service } = await connected();
  expect(() => service.save(caller, { ...record(), answer: '篡改原文' })).toThrow('original_hash_mismatch');
  const s = { market: 'SYNTHETIC', symbol: 'DEMO', name: '合成证券' };
  expect(() => service.save(caller, { ...record(), securities: [s, s] })).toThrow('duplicate_security');
  expect(() => service.status(caller, 'report-1')).toThrow('record_not_found');
});

test('same-identity reauthorization restores history and retryable backlog without changing target version', async () => {
  const { service, store, remote } = await connected();
  service.save(caller, record()); await service.drain(caller);
  service.save(caller, record(caller, 'queued'));
  const old = service.connection(caller)!;
  service.disconnect(caller);
  store.put('grants', 'new-grant', { id: 'new-grant', owner: ownerFor(caller), chatId: caller.chatId, confirmed: true,
    workspaceId: 'workspace-a', userId: 'notion-alice' });
  await service.connect(caller, 'new-grant', old.root);
  expect(service.connection(caller)?.version).toBe(old.version);
  expect((await service.read(caller, 'report-1')).complete).toBe(true);
  expect((await service.drain(caller))[0]?.state).toBe('saved');
});

test('an interrupted write remains eligible for a fresh worker after graceful shutdown', async () => {
  const { service, store, remote } = await connected();
  const controller = new AbortController();
  service.save(caller, record());
  const session = async () => {
    const base = remote.session();
    return { ...base, call: async (name: string, args: Record<string, unknown>) => {
      const result = await base.call(name, args);
      if (name === 'notion-create-pages') controller.abort();
      return result;
    } };
  };
  const interrupted = new NotionArchiveService({ store, session });
  expect((await interrupted.drain(caller, controller.signal))[0]?.state).toBe('queued');
  const resumed = new NotionArchiveService({ store, session: async () => remote.session() });
  expect((await resumed.drain(caller))[0]?.state).toBe('saved');
  expect(remote.pages.size).toBe(2);
});

test('a pending watch reports revoked authorization instead of staying syncing forever', async () => {
  let now = Date.now();
  const { service, store, remote } = await connected(() => now);
  service.save(caller, { ...record(), securities: [{ market: 'SYNTHETIC', symbol: 'DEMO', name: '合成证券' }] }); await service.drain(caller);
  remote.asyncUpdate = true;
  await service.setWatchState(caller, 'SYNTHETIC:DEMO', '重点关注');
  now += 3000;
  const revoked = new NotionArchiveService({ store, now: () => now, session: async () => { throw new NotionError('reconnect_required'); } });
  await revoked.drain(caller);
  expect(revoked.watchStatus(caller, 'SYNTHETIC:DEMO')).toMatchObject({ syncState: 'needs_repair', code: 'reconnect_required' });
  expect(revoked.pendingCallers()).toHaveLength(0);
});

test('returning to a previous root keeps its old async watch paused and accepts an explicit new action', async () => {
  const { service, remote } = await connected();
  const root = service.connection(caller)!.root;
  service.save(caller, { ...record(), securities: [{ market: 'SYNTHETIC', symbol: 'DEMO', name: '合成证券' }] }); await service.drain(caller);
  remote.asyncUpdate = true;
  await service.setWatchState(caller, 'SYNTHETIC:DEMO', '重点关注');
  await service.connect(caller, 'grant-a', remote.root()); await service.initialize(caller);
  await service.connect(caller, 'grant-a', root); await service.initialize(caller);
  expect(await service.setWatchState(caller, 'SYNTHETIC:DEMO', '归档')).toMatchObject({ syncState: 'saved', state: '归档' });
  expect(remote.databases.size).toBe(4);
});

test('paused and invalid-authorized connections can be unlinked without enabling uploads', async () => {
  const { service, store } = await connected();
  store.putSecret('tokens:grant-a', { access_token: 'synthetic-private-token' });
  service.pause(caller); service.pause(caller);
  service.disconnect(caller); service.disconnect(caller);
  expect(service.connection(caller)?.enabled).toBe(false);
  expect(store.getSecret('tokens:grant-a')).toBeUndefined();
  expect(store.get('grants', 'grant-a')).toBeUndefined();
});

async function freshDeployment(remote: TestNotionServer, root: string) {
  const { store } = setup();
  store.put('grants', 'ecs-grant', { id: 'ecs-grant', owner: ownerFor(caller), chatId: caller.chatId, confirmed: true });
  const service = new NotionArchiveService({ store, session: async () => remote.session() });
  await service.connect(caller, 'ecs-grant', root);
  return service;
}

test('a fresh deployment reuses validated existing databases without creating duplicates', async () => {
  const old = await connected();
  const connection = old.service.connection(caller)!;
  const fresh = await freshDeployment(old.remote, connection.root);
  const initialized = await fresh.initialize(caller);
  expect(initialized.workspace).toEqual(connection.workspace);
  expect(old.remote.databases.size).toBe(2);
  await fresh.initialize(caller);
  expect(old.remote.databases.size).toBe(2);
});

test('existing database adoption rejects missing markers and changed field types', async () => {
  for (const mutation of ['marker', 'type']) {
    const old = await connected();
    const connection = old.service.connection(caller)!;
    const stock = old.remote.databases.get(connection.workspace!.stocks.id)!;
    if (mutation === 'marker') delete stock.schema['代码'];
    else stock.schema['代码']!.type = 'number';
    const fresh = await freshDeployment(old.remote, connection.root);
    await expect(fresh.initialize(caller)).rejects.toThrow('schema_needs_repair');
    expect(old.remote.databases.size).toBe(2);
  }
});

test('adoption verifies the analyses relation points to the selected stocks source', async () => {
  const old = await connected();
  const connection = old.service.connection(caller)!;
  old.remote.databases.get(connection.workspace!.analyses.id)!.schema['股票']!.dataSourceUrl = `collection://${'f'.repeat(32)}`;
  const fresh = await freshDeployment(old.remote, connection.root);
  await expect(fresh.initialize(caller)).rejects.toThrow('relation_target_needs_repair');
  expect(old.remote.databases.size).toBe(2);
});

test('ambiguous or incomplete root discovery cannot trigger duplicate database creation', async () => {
  for (const mutation of ['ambiguous', 'incomplete']) {
    const old = await connected();
    const connection = old.service.connection(caller)!;
    if (mutation === 'ambiguous') old.remote.pages.get(connection.root)!.content +=
      `\n<database url="https://www.notion.so/${connection.workspace!.stocks.id}">关注股票</database>`;
    else old.remote.truncated = true;
    const fresh = await freshDeployment(old.remote, connection.root);
    await expect(fresh.initialize(caller)).rejects.toThrow(mutation === 'ambiguous' ? 'initialization_ambiguous_databases' : 'initialization_read_incomplete');
    expect(old.remote.databases.size).toBe(2);
  }
});

async function rootWithTwoDatabasePairs() {
  const old = await connected();
  const connection = old.service.connection(caller)!;
  const originalStocks = old.remote.databases.get(connection.workspace!.stocks.id)!;
  const originalAnalyses = old.remote.databases.get(connection.workspace!.analyses.id)!;
  const otherStocks = { ...structuredClone(originalStocks), id: 'c'.repeat(32), source: `collection://${'e'.repeat(32)}` };
  const otherAnalyses = { ...structuredClone(originalAnalyses), id: 'd'.repeat(32), source: `collection://${'f'.repeat(32)}` };
  otherAnalyses.schema['股票']!.dataSourceUrl = otherStocks.source;
  old.remote.databases.set(otherStocks.id, otherStocks); old.remote.databases.set(otherAnalyses.id, otherAnalyses);
  old.remote.pages.get(connection.root)!.content = [originalStocks, originalAnalyses, otherStocks, otherAnalyses]
    .map(db => `<database url="https://www.notion.so/${db.id}" data-source-url="${db.source}">${db.title}</database>`).join('\n');
  return { ...old, connection, otherStocks, otherAnalyses };
}

test('explicit selection reuses the intended database pair and reads url rather than data-source-url', async () => {
  const old = await rootWithTwoDatabasePairs();
  const fresh = await freshDeployment(old.remote, old.connection.root);
  const selected = { stocks: old.connection.workspace!.stocks.id, analyses: old.connection.workspace!.analyses.id };
  const result = await fresh.initialize(caller, selected);
  expect(result.workspace).toEqual(old.connection.workspace);
  expect(old.remote.databases.size).toBe(4);
});

test('explicit database selection cannot mix pairs or select a database absent from the root', async () => {
  const old = await rootWithTwoDatabasePairs();
  const fresh = await freshDeployment(old.remote, old.connection.root);
  await expect(fresh.initialize(caller, { stocks: 'b'.repeat(32), analyses: old.connection.workspace!.analyses.id }))
    .rejects.toThrow('initialization_selection_missing');
  await expect(fresh.initialize(caller, { stocks: old.connection.workspace!.stocks.id, analyses: old.otherAnalyses.id }))
    .rejects.toThrow('relation_target_needs_repair');
  expect(old.remote.databases.size).toBe(4);
});
