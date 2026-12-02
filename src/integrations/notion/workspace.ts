import { z } from 'zod';
import { notionId, notionPageRef, type NotionMcp, type NotionRow, type NotionRowFilter, type NotionRowFilterGroup } from './mcp.js';
import { NotionError, type DatabaseRef } from './types.js';

const watchStates = ['观察', '重点关注', '暂停跟踪', '归档', '未关注'] as const;
const openReviewStates = ['待复判', '复判中'];
const dynamicsKind = '动态跟进';
const commonFilters = {
  security: z.string().trim().min(1).max(100).optional()
    .describe('A stock name, exchange-qualified symbol or market:code. Omit for all stocks.'),
  limit: z.number().int().min(1).max(10).optional().describe('Maximum items to return. Defaults to 6.'),
};
const dayCount = z.number().int().min(1).max(90).optional();

export const workspaceInputs = {
  overview: z.object({}).strict(),
  watch: z.object({
    ...commonFilters,
    watchState: z.enum(watchStates).optional().describe('Defaults to observations and focus stocks.'),
  }).strict(),
  dynamics: z.object({
    ...commonFilters,
    days: dayCount.describe('Number of calendar days including today in Asia/Shanghai. Defaults to 7.'),
  }).strict(),
  reviews: z.object({
    ...commonFilters,
    state: z.enum(['open', 'completed', 'all']).optional().describe('Defaults to open reviews.'),
    focusOnly: z.boolean().optional().describe('Only include stocks marked 重点关注.'),
    evidenceWithinDays: dayCount.describe('Only include items with explicitly linked dynamics within this many calendar days, including today. Use 7 for recent evidence when unspecified.'),
  }).strict(),
};

export const workspaceRequestSchema = z.discriminatedUnion('kind', [
  workspaceInputs.overview.extend({ kind: z.literal('overview') }),
  workspaceInputs.watch.extend({ kind: z.literal('watch') }),
  workspaceInputs.dynamics.extend({ kind: z.literal('dynamics') }),
  workspaceInputs.reviews.extend({ kind: z.literal('reviews') }),
]);

export type WorkspaceRequest = z.infer<typeof workspaceRequestSchema>;
type WorkspaceDatabases = { stocks: DatabaseRef; analyses: DatabaseRef; reviews: DatabaseRef };
type Rows = Awaited<ReturnType<NotionMcp['rows']>>;

const chinaDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

function calendarDate(value: string): string {
  if (z.iso.date().safeParse(value).success) return value;
  if (!z.iso.datetime({ offset: true }).safeParse(value).success) throw new NotionError('invalid_workspace_row');
  return chinaDate.format(new Date(value));
}

function daysBefore(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - days);
  return day.toISOString().slice(0, 10);
}

function text(row: NotionRow, db: DatabaseRef, key: string, maxLength = 400): string | undefined {
  const field = db.fields[key]!;
  const value = row.properties[field.type === 'date' ? `date:${field.name}:start` : field.name];
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value !== 'string') throw new NotionError('invalid_workspace_row');
  return field.type === 'date' ? calendarDate(value) : value.trim().slice(0, maxLength);
}

function relations(row: NotionRow, db: DatabaseRef, key: string): string[] {
  let value = row.properties[db.fields[key]!.name];
  if (value === null || value === undefined || value === '') return [];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); }
    catch { throw new NotionError('invalid_workspace_relation'); }
  }
  const links = z.array(z.string()).max(100).safeParse(value);
  if (!links.success) throw new NotionError('invalid_workspace_relation');
  return [...new Set(links.data.map(link => notionPageRef(link).id))];
}

function filter(db: DatabaseRef, key: string, propertyType: NotionRowFilter['propertyType'],
  operator: NotionRowFilter['operator'], value: string): NotionRowFilter {
  return { type: 'property', property: db.fields[key]!.name, propertyType, operator, value: { type: 'exact', value } };
}

function stockSummary(row: NotionRow, db: DatabaseRef) {
  return {
    id: row.id, url: row.url, name: text(row, db, '名称', 120),
    market: text(row, db, '市场', 40), code: text(row, db, '代码', 50), watchState: text(row, db, '关注状态', 40),
    summary: text(row, db, '最新摘要'), researchedOn: text(row, db, '研究时间'),
  };
}

type Stock = ReturnType<typeof stockSummary>;

function stockLink({ name, code, url, watchState }: Stock) {
  return { name, code, url, watchState };
}

function selectedStocks(stocks: Stock[], security?: string): Stock[] {
  if (!security) return stocks;
  const term = security.toLowerCase();
  const exact = stocks.filter(stock => [stock.name, stock.code, `${stock.market}:${stock.code}`]
    .some(value => value?.toLowerCase() === term));
  const candidates = exact.length > 0 ? exact : stocks.filter(stock => stock.name?.toLowerCase().includes(term));
  if (candidates.length > 1) throw new NotionError('workspace_stock_ambiguous');
  return candidates;
}

async function readStocks(api: NotionMcp, db: DatabaseRef, guard: () => void, security?: string, states?: readonly string[]) {
  const filters: NotionRowFilterGroup['filters'] = [];
  if (states) {
    filters.push({ type: 'group', operator: 'or', filters: states.map(state => filter(db, '关注状态', 'select', 'enum_is', state)) });
  }
  if (security) {
    const code = security.split(':').at(-1)!;
    const values = [...new Set([code, code.toUpperCase(), code.toLowerCase()])];
    filters.push({ type: 'group', operator: 'or', filters: [
      filter(db, '名称', 'title', 'string_contains', security),
      ...values.map(value => filter(db, '代码', 'text', 'string_is', value)),
    ] });
  }
  const rows = await api.rows(db, {
    ...(filters.length ? { filter: { type: 'group', operator: 'and', filters } } : {}),
    sort: [{ property: db.fields['研究时间']!.name, direction: 'descending' }],
  }, guard);
  const stocks = rows.items.map(row => stockSummary(row, db));
  return { items: selectedStocks(stocks.filter(stock => !states || states.includes(stock.watchState ?? '')), security), complete: rows.complete };
}

function researchSummary(row: NotionRow, db: DatabaseRef) {
  return {
    url: row.url, title: text(row, db, '标题', 120), kind: text(row, db, '类型', 50),
    researchedOn: text(row, db, '研究时间'), dataAsOf: text(row, db, '数据截至'), summary: text(row, db, '摘要'),
  };
}

function dateWindow(now: number, days: number) {
  const through = chinaDate.format(new Date(now));
  return { from: daysBefore(through, days - 1), through };
}

async function readDynamics(api: NotionMcp, db: DatabaseRef, guard: () => void, window: ReturnType<typeof dateWindow> | undefined, stock?: Stock) {
  const filters = [filter(db, '类型', 'text', 'string_is', dynamicsKind)];
  // Include one extra date for remote UTC comparison, then apply Shanghai dates locally.
  if (window) filters.push(
    filter(db, '研究时间', 'date', 'date_is_on_or_after', daysBefore(window.from, 1)),
    filter(db, '研究时间', 'date', 'date_is_on_or_before', daysBefore(window.through, -1)),
  );
  if (stock) filters.push(filter(db, '股票', 'relation', 'relation_contains', stock.url));
  const rows = await api.rows(db, {
    filter: { type: 'group', operator: 'and', filters },
    sort: [{ property: db.fields['研究时间']!.name, direction: 'descending' }],
  }, guard);
  const items = rows.items.flatMap(row => {
    const item = researchSummary(row, db);
    if (item.kind !== dynamicsKind || (window && (!item.researchedOn || item.researchedOn < window.from || item.researchedOn > window.through))) return [];
    return [{ ...item, id: row.id, stockIds: relations(row, db, '股票'), complete: true }];
  });
  return { items, complete: rows.complete };
}

function result<T, K extends 'watch' | 'dynamics' | 'reviews'>(kind: K, items: T[], complete: boolean, limit: number) {
  return { kind, source: 'notion_live' as const, complete: complete && items.length <= limit,
    items: items.slice(0, limit) };
}

function readReviewRows(api: NotionMcp, db: DatabaseRef, guard: () => void, state: 'open' | 'completed' | 'all', stock?: Stock): Promise<Rows> {
  const states = state === 'all' ? undefined : state === 'open' ? openReviewStates : ['已完成'];
  const filters: NotionRowFilterGroup['filters'] = [];
  if (states) filters.push({ type: 'group', operator: 'or', filters: states.map(value => filter(db, '状态', 'select', 'enum_is', value)) });
  if (stock) filters.push(filter(db, '股票', 'relation', 'relation_contains', stock.url));
  return api.rows(db, {
    ...(filters.length ? { filter: { type: 'group', operator: 'and', filters } } : {}),
    sort: [{ property: db.fields['截止日']!.name, direction: 'ascending' }],
  }, guard);
}

async function readRelatedResearch(api: NotionMcp, root: string, analyses: DatabaseRef, id: string, guard: () => void) {
  guard();
  const page = await api.fetch(id);
  guard();
  if (page.id !== id || !page.ancestorIds?.includes(root) ||
    !page.parentSource?.startsWith('collection://') || notionId(page.parentSource) !== notionId(analyses.source)) {
    throw new NotionError('resource_outside_target');
  }
  const row = { ...notionPageRef(page.url), properties: page.properties };
  return { ...researchSummary(row, analyses), id, stockIds: relations(row, analyses, '股票'), complete: page.complete };
}

export async function queryResearchWorkspace(api: NotionMcp, root: string, db: WorkspaceDatabases,
  request: Exclude<WorkspaceRequest, { kind: 'overview' }>, now: number, guard: () => void) {
  const limit = request.limit ?? 6;
  if (request.kind === 'watch') {
    const stocks = await readStocks(api, db.stocks, guard, request.security, request.watchState ? [request.watchState] : ['观察', '重点关注']);
    const items = stocks.items.filter(stock => stock.market !== 'SYNTHETIC').map(({ id, ...stock }) => stock);
    return result('watch', items, stocks.complete, limit);
  }
  if (request.kind === 'dynamics') {
    const window = dateWindow(now, request.days ?? 7);
    const stocks = await readStocks(api, db.stocks, guard, request.security);
    guard();
    if (request.security && stocks.items.length === 0) return { ...result('dynamics', [], stocks.complete, limit), window };
    const updates = await readDynamics(api, db.analyses, guard, window, request.security ? stocks.items[0] : undefined);
    guard();
    const stockById = new Map(stocks.items.map(stock => [stock.id, stock]));
    let complete = updates.complete && stocks.complete;
    const items = updates.items.flatMap(({ id, stockIds, ...item }) => {
      const linkedStocks = stockIds.flatMap(stockId => {
        const stock = stockById.get(stockId);
        return stock ? [stockLink(stock)] : [];
      });
      if (request.security && linkedStocks.length === 0) return [];
      if (!request.security && linkedStocks.length !== stockIds.length) complete = false;
      return [{ ...item, stocks: linkedStocks }];
    });
    return { ...result('dynamics', items, complete, limit), window };
  }

  const reviewState = request.state ?? 'open';
  const window = request.evidenceWithinDays ? dateWindow(now, request.evidenceWithinDays) : undefined;
  const windowDetails = window ? { window } : {};
  const stocks = await readStocks(api, db.stocks, guard, request.security, request.focusOnly ? ['重点关注'] : undefined);
  guard();
  if (!stocks.items.length) return { ...result('reviews', [], stocks.complete, limit), ...windowDetails };
  const stockFilter = request.security ? stocks.items[0] : undefined;
  const [reviews, dynamics] = await Promise.all([
    readReviewRows(api, db.reviews, guard, reviewState, stockFilter),
    readDynamics(api, db.analyses, guard, window, stockFilter),
  ]);
  guard();
  const stockById = new Map(stocks.items.map(stock => [stock.id, stock]));
  const evidenceById = new Map(dynamics.items.map(item => [item.id, item]));
  // A missing filtered row may be old, undated, truncated, or unreadable. Resolve
  // only explicit links and bound the fallback work for a broad query.
  const unresolved = new Set<string>();
  let complete = stocks.complete && reviews.complete && dynamics.complete;
  const items = [];
  for (const row of reviews.items) {
    const state = text(row, db.reviews, '状态');
    if (!state || (reviewState === 'open' && !openReviewStates.includes(state)) ||
      (reviewState === 'completed' && state !== '已完成')) continue;
    const stockIds = relations(row, db.reviews, '股票');
    if (stockIds.length !== 1) {
      complete = false;
      continue;
    }
    const stock = stockById.get(stockIds[0]!);
    if (!stock && !request.focusOnly && !request.security) complete = false;
    if (!stock || stock.market === 'SYNTHETIC') continue;
    const baselineIds = relations(row, db.reviews, '原判断');
    if (baselineIds.length > 1) throw new NotionError('workspace_relation_mismatch');
    const evidence = [];
    for (const id of relations(row, db.reviews, '新证据')) {
      let item = evidenceById.get(id);
      if (!item && !unresolved.has(id) && unresolved.size < 12) {
        unresolved.add(id);
        try {
          item = await readRelatedResearch(api, root, db.analyses, id, guard);
          evidenceById.set(id, item);
        } catch (error) {
          if (!(error instanceof NotionError) || !['resource_inaccessible', 'resource_outside_target'].includes(error.code)) throw error;
        }
      }
      if (!item || item.kind !== dynamicsKind || !item.stockIds.includes(stock.id) ||
        (window && !item.researchedOn)) {
        complete = false;
        continue;
      }
      if (!item.complete) complete = false;
      if (window && item.researchedOn && (item.researchedOn < window.from || item.researchedOn > window.through)) continue;
      const { id: _id, stockIds: _stockIds, ...summary } = item;
      evidence.push(summary);
    }
    if (window && evidence.length === 0) continue;
    if (items.length === limit) {
      complete = false;
      break;
    }
    if (evidence.length > 5) complete = false;
    const baseline = baselineIds[0] ? await readRelatedResearch(api, root, db.analyses, baselineIds[0], guard) : undefined;
    if (baseline && !baseline.stockIds.includes(stock.id)) throw new NotionError('workspace_relation_mismatch');
    if (baseline?.complete === false) complete = false;
    items.push({
      url: row.url, title: text(row, db.reviews, '复判问题', 120), state, dueDate: text(row, db.reviews, '截止日'),
      excerpt: text(row, db.reviews, '判断摘录'), conclusion: text(row, db.reviews, '结论', 60),
      stock: stockLink(stock), baseline: baseline && researchLink(baseline), evidence: evidence.slice(0, 5),
    });
  }
  return { ...result('reviews', items, complete, limit), ...windowDetails };
}

function researchLink({ id, stockIds, ...summary }: Awaited<ReturnType<typeof readRelatedResearch>>) {
  return summary;
}
