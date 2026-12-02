import { afterEach, expect, test } from 'bun:test';
import { NotionArchiveService } from './service.js';
import { NotionStore } from './store.js';
import { ownerFor, type ArchiveCaller, type DatabaseRef, type NotionSession } from './types.js';

const caller: ArchiveCaller = { channel: 'feishu', accountId: 'app', senderId: 'alice', chatId: 'private-chat' };
const id = (n: number) => n.toString(16).padStart(32, '0');
const link = (n: number) => `https://app.notion.com/p/${id(n)}`;
const source = (n: number) => `collection://${id(n)}`;
const root = id(1);
const stores: NotionStore[] = [];
afterEach(() => stores.splice(0).forEach(store => store.close()));

function database(n: number, dataSource: number, fields: Record<string, string>, targets: Record<string, number> = {}): DatabaseRef {
  return { id: id(n), source: source(dataSource), fields: Object.fromEntries(
    Object.entries(fields).map(([name, type]) => [name, { id: name, name, type, targetSource: targets[name] ? source(targets[name]) : undefined }]),
  ) };
}

function setup() {
  const stock = database(5, 8, { 名称: 'title', 市场: 'text', 代码: 'text', 关注状态: 'select', 最新摘要: 'text', 研究时间: 'date' });
  const analysis = database(6, 9, { 标题: 'title', 类型: 'text', 摘要: 'text', 研究时间: 'date', 数据截至: 'date', 股票: 'relation' }, { 股票: 8 });
  const reviews = database(7, 10, {
    复判问题: 'title', 状态: 'select', 截止日: 'date', 判断摘录: 'text', 结论: 'select',
    股票: 'relation', 原判断: 'relation', 新证据: 'relation',
  }, { 股票: 8, 原判断: 9, 新证据: 9 });
  const databases = [stock, analysis, reviews];
  const navigation = ['我的关注', '近期动态', '待复判'];
  const state = { partial: false, outside: false, baselineTruncated: false, largeLists: false,
    queryAccess: undefined as { status: string; reason?: string } | undefined,
    rowModes: [] as string[], filterSavedView: false,
    afterQuery: undefined as (() => void) | undefined, requests: [] as string[] };
  const store = new NotionStore(':memory:', Buffer.alloc(32, 1).toString('base64'));
  stores.push(store);
  const owner = ownerFor(caller);
  store.put('grants', 'grant', { id: 'grant', confirmed: true, owner, chatId: caller.chatId });
  store.put('connections', `${owner}:${caller.chatId}`, {
    id: 'grant', owner, chatId: caller.chatId, root, enabled: true, version: 1,
    workspace: { stocks: stock, analyses: analysis },
  });
  const rows = new Map<string, Record<string, unknown>[]>([
    [stock.source, [
      { url: link(20), 名称: '示例 · 青岚材料', 市场: 'DEMO', 代码: 'DEMO-01', 关注状态: '重点关注' },
      { url: link(21), 名称: '示例 · 远川设备', 市场: 'DEMO', 代码: 'DEMO-02', 关注状态: '观察' },
    ]],
    [analysis.source, [
      { url: link(30), 标题: '示例季报', 类型: '动态跟进', 'date:研究时间:start': '2026-11-18', 股票: JSON.stringify([link(20)]) },
      { url: link(31), 标题: '同股减持公告', 类型: '动态跟进', 'date:研究时间:start': '2026-11-17', 股票: JSON.stringify([link(20)]) },
      { url: link(32), 标题: '另一只股票的动态', 类型: '动态跟进', 'date:研究时间:start': '2026-11-18', 股票: JSON.stringify([link(21)]) },
    ]],
    [reviews.source, [
      { url: link(40), 复判问题: '毛利率压力缓解了吗？', 股票: [link(20)], 原判断: [link(29)], 新证据: [link(30)], 状态: '待复判', 'date:截止日:start': '2026-11-23' },
      { url: link(41), 复判问题: '另一项已经完成', 股票: [link(20)], 新证据: [link(31)], 状态: '已完成' },
      { url: link(42), 复判问题: '在手订单何时转化为收入？', 股票: [link(21)], 新证据: [link(32)], 状态: '待复判' },
    ]],
  ]);
  const session = (): NotionSession => ({
    tools: async () => ['fetch', 'create-database', 'create-pages', 'update-page', 'query-data-sources', ...(state.queryAccess ? ['get-tool-access'] : [])]
      .map(name => ({ name, inputSchema: { type: 'object' } })),
    async call(name, args) {
      state.requests.push(name);
      if (name === 'get-tool-access') return { structuredContent: { current_tool_access: {
        fetch: { status: 'available' }, create_database: { status: 'available' },
        create_pages: { status: 'available' }, update_page: { status: 'available' },
        query_data_sources: state.queryAccess,
      } } };
      if (name === 'query-data-sources') {
        state.afterQuery?.();
        const data = args.data as { mode: string; data_source_url: string; filter?: unknown; view_url?: string; start_cursor?: string };
        const { data_source_url, filter } = data;
        state.rowModes.push(data.mode);
        if (data.mode === 'view') {
          const db = databases.find((entry, i) => data.view_url === `view://${id(105 + i)}`);
          const list = rows.get(db?.source ?? '');
          if (!list) throw new Error('Unexpected saved view');
          const start = Number(data.start_cursor ?? '0');
          const next_cursor = start + 1 < list.length ? String(start + 1) : undefined;
          return { structuredContent: { results: list.slice(start, start + 1), has_more: Boolean(next_cursor), next_cursor } };
        }
        if (state.queryAccess?.status === 'plan_required') throw new Error('Rows mode must not run when the plan is restricted');
        if (state.largeLists) {
          const criteria = JSON.stringify(filter ?? {});
          const narrowed = data_source_url === stock.source ? criteria.includes('DEMO-01') :
            criteria.includes('relation_contains') && criteria.includes(link(20));
          if (!narrowed) return { structuredContent: { results: [], has_more: true } };
        }
        return { structuredContent: { results: rows.get(data_source_url), has_more: state.partial } };
      }
      if (name !== 'fetch' || typeof args.id !== 'string') throw new Error(`Unexpected call: ${name}`);
      if (args.id.startsWith('notion://')) return { structuredContent: { text: 'Test docs' } };
      const savedView = (db: DatabaseRef, n: number) => {
        const value = { dataSourceUrl: db.source, type: 'table', name: 'Default',
          ...(state.filterSavedView ? { advancedFilter: { filters: [{ fake: true }] } } : {}) };
        return `<view url="view://${id(n)}">\n${JSON.stringify(value)}\n</view>`;
      };
      if (args.id.startsWith('view://')) {
        const n = Number.parseInt(args.id.slice(7), 16);
        return { structuredContent: { text: savedView(databases[n - 105]!, n) } };
      }
      const n = Number.parseInt(args.id.replaceAll('-', ''), 16);
      const db = databases.find(item => item.id === id(n));
      const inside = !state.outside || n !== 7;
      const ancestry = inside ? `<ancestor-path><ancestor-2-page url="${link(1)}"/></ancestor-path>` : '<ancestor-path></ancestor-path>';
      if (db) {
        const schema = Object.fromEntries(Object.entries(db.fields).map(([key, field]) => [key, {
          name: field.name, type: field.type, description: db === reviews ? '' : `ek:v1:${key}`, dataSourceUrl: field.targetSource,
        }]));
        return { structuredContent: { text: `<database url="${link(n)}">${ancestry}<data-source url="${db.source}"><data-source-state>${JSON.stringify({ schema })}</data-source-state></data-source><views>${savedView(db, n + 100)}</views></database>` } };
      }
      const title = n === 1 ? '来财' : navigation[n - 2];
      const contents = n === 1
        ? navigation.map((name, i) => `<page url="${link(i + 2)}">\n${name}\n</page>`).join('\n') +
          `\n<toggle>数据库入口\n<database url="${link(7)}" data-source-url="${source(10)}" inline="false">复判事项</database>\n</toggle>`
        : `<database url="${link(n + 10)}" data-source-url="${databases[n - 2]?.source}" inline="true"></database>`;
      if (n === 29 || n === 34) return { structuredContent: {
        url: link(n),
        truncated: n === 29 && state.baselineTruncated,
        properties: n === 29 ? { 标题: '原始研究', 股票: [link(20)] } : { 标题: '日期缺失的公告', 类型: '动态跟进', 股票: [link(20)] },
        text: `<ancestor-path><parent-data-source url="${analysis.source}"/><ancestor-3-page url="${link(1)}"/></ancestor-path><content>原文</content>`,
      } };
      return { structuredContent: { url: link(n), properties: { title }, text: `${n === 1 ? '' : ancestry}<content>${contents}</content>` } };
    },
    async close() {},
  });
  const makeService = () => new NotionArchiveService({
    store, session: async () => session(), now: () => Date.parse('2026-11-19T08:00:00Z'),
  });
  const service = makeService();
  return { service, makeService, navigation, rows, state };
}

test('joins a focused stock to an open review and its explicitly linked live evidence', async () => {
  const { service, state } = setup();
  expect((await service.query(caller)).items).toEqual([]);
  const result = await service.readWorkspace(caller, { kind: 'reviews', focusOnly: true, evidenceWithinDays: 7 });
  expect(result).toMatchObject({
    source: 'notion_live', complete: true,
    items: [{
      title: '毛利率压力缓解了吗？', url: link(40), dueDate: '2026-11-23',
      stock: { name: '示例 · 青岚材料', url: link(20) },
      baseline: { title: '原始研究', url: link(29) },
      evidence: [{ title: '示例季报', url: link(30) }],
    }],
  });
  expect(state.requests.every(name => name === 'fetch' || name === 'query-data-sources')).toBe(true);
});

test('a blocked Notion row query does not disable the fetch-only workspace overview', async () => {
  const { service, state } = setup();
  state.queryAccess = { status: 'unavailable', reason: 'Workspace query quota reached' };
  expect(await service.readWorkspace(caller, { kind: 'overview' })).toMatchObject({
    kind: 'overview', complete: true, pages: [{ name: '我的关注' }, { name: '近期动态' }, { name: '待复判' }],
  });
  expect(state.requests).not.toContain('query-data-sources');
});

test('plan-restricted rows use paginated unfiltered saved views with the same evidence filters', async () => {
  const { service, state } = setup();
  state.queryAccess = { status: 'plan_required' };
  expect(await service.readWorkspace(caller, { kind: 'reviews', focusOnly: true, evidenceWithinDays: 7 })).toMatchObject({
    complete: true, items: [{ title: '毛利率压力缓解了吗？', evidence: [{ title: '示例季报' }] }],
  });
  expect(state.rowModes).toEqual(['view', 'view', 'view', 'view', 'view', 'view', 'view', 'view']);
  state.filterSavedView = true;
  await expect(service.readWorkspace(caller, { kind: 'reviews' })).rejects.toThrow('workspace_unfiltered_view_required');
});

test('resolves all workspace sections and keeps the same binding after a page is renamed', async () => {
  const { service, makeService, navigation } = setup();
  const expected = [{ name: '我的关注', url: link(2) }, { name: '近期动态', url: link(3) }, { name: '待复判', url: link(4) }];
  expect(await service.readWorkspace(caller, { kind: 'overview' })).toMatchObject({
    kind: 'overview', home: { name: '来财', url: link(1) }, pages: expected,
  });
  navigation[1] = '动态时间线';
  expect(await makeService().readWorkspace(caller, { kind: 'overview' })).toMatchObject({
    pages: [expected[0], { name: '动态时间线', url: link(3) }, expected[2]],
  });
});

test('lists live watched stocks and calendar-bounded dynamics with their stock links', async () => {
  const { service, rows } = setup();
  rows.get(source(9))!.push({
    url: link(33), 标题: '上海时间今天的动态', 类型: '动态跟进',
    'date:研究时间:start': '2026-11-18T17:00:00.000Z', 股票: [link(20)],
  });
  expect(await service.readWorkspace(caller, { kind: 'watch', watchState: '重点关注' })).toMatchObject({
    complete: true, items: [{ name: '示例 · 青岚材料', url: link(20) }],
  });
  expect(await service.readWorkspace(caller, { kind: 'dynamics', security: '青岚材料', days: 1 })).toMatchObject({
    complete: true, window: { from: '2026-11-19', through: '2026-11-19' }, items: [{
      title: '上海时间今天的动态', url: link(33), stocks: [{ name: '示例 · 青岚材料', url: link(20) }],
    }],
  });
});

test('marks bounded provider results partial and excludes a relation to an unrelated stock', async () => {
  const { service, rows, state } = setup();
  rows.get(source(10))![0]!.新证据 = [link(32)];
  state.partial = true;
  expect(await service.readWorkspace(caller, { kind: 'reviews', focusOnly: true, evidenceWithinDays: 7 }))
    .toMatchObject({ complete: false, items: [] });
});

test('refuses unbound callers, out-of-root data sources and a pause during the request', async () => {
  const { service, state } = setup();
  expect(service.canReadWorkspace({ ...caller, chatId: 'other-chat' })).toBe(false);
  await expect(service.readWorkspace({ ...caller, senderId: 'bob' }, { kind: 'watch' })).rejects.toThrow('not_enabled');
  expect(state.requests).toEqual([]);
  state.outside = true;
  await expect(service.readWorkspace(caller, { kind: 'watch' })).rejects.toThrow('resource_outside_target');
  expect(state.requests).not.toContain('query-data-sources');
  state.outside = false;
  state.afterQuery = () => service.pause(caller);
  await expect(service.readWorkspace(caller, { kind: 'watch' })).rejects.toThrow('not_enabled');
  expect(service.canReadWorkspace(caller)).toBe(false);
});

test('missing evidence dates and truncated baselines are visible as incomplete', async () => {
  const { service, rows, state } = setup();
  rows.get(source(10))![0]!.新证据 = [link(34)];
  const query = { kind: 'reviews', focusOnly: true, evidenceWithinDays: 7 } as const;
  expect(await service.readWorkspace(caller, query)).toMatchObject({ complete: false, items: [] });
  rows.get(source(10))![0]!.新证据 = [link(30)];
  state.baselineTruncated = true;
  expect(await service.readWorkspace(caller, query)).toMatchObject({
    complete: false, items: [{ baseline: { title: '原始研究', complete: false } }],
  });
});

test('an aborted workspace query does not return data to the caller', async () => {
  const { service, state } = setup();
  const controller = new AbortController();
  state.afterQuery = () => controller.abort();
  await expect(service.readWorkspace(caller, { kind: 'watch' }, controller.signal)).rejects
    .toThrow('workspace_query_cancelled');
});

test('a stock-specific review can be found when the broad provider pages are incomplete', async () => {
  const { service, state } = setup();
  state.largeLists = true;
  const query = { kind: 'reviews', focusOnly: true, evidenceWithinDays: 7 } as const;
  expect(await service.readWorkspace(caller, query)).toMatchObject({ complete: false, items: [] });
  expect(await service.readWorkspace(caller, { ...query, security: 'DEMO:DEMO-01' })).toMatchObject({
    complete: true, items: [{ title: '毛利率压力缓解了吗？', evidence: [{ title: '示例季报' }] }],
  });
});
