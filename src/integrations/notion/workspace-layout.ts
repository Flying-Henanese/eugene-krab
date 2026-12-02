import { notionId, notionPageRef, type NotionMcp } from './mcp.js';
import { NotionError, type Connection, type DatabaseRef, type RemotePage } from './types.js';

const sections = [
  { key: 'stocks', title: '我的关注', purpose: '查看关注股票与最新研究摘要' },
  { key: 'analyses', title: '近期动态', purpose: '按股票和日期查阅已记录的动态' },
  { key: 'reviews', title: '待复判', purpose: '查询复判状态、原判断与明确关联的新证据' },
] as const;

type Section = typeof sections[number]['key'];

export type ResearchWorkspaceBinding = {
  pages: Record<Section, string>;
  reviewDatabase: string;
  reviewSource: string;
};

type WorkspaceDatabases = Record<Section, DatabaseRef>;

const reviewFields = {
  复判问题: 'title',
  状态: 'select',
  截止日: 'date',
  判断摘录: 'text',
  结论: 'select',
  股票: 'relation',
  原判断: 'relation',
  新证据: 'relation',
};

function pageBody(page: RemotePage): string {
  const body = page.content.match(/<content>\s*([\s\S]*?)\s*<\/content>/)?.[1];
  if (!page.complete || body === undefined) throw new NotionError('workspace_layout_incomplete');
  return body;
}

function databaseLinks(page: RemotePage) {
  return [...pageBody(page).matchAll(/<database\s+([^>]+)>/g)].flatMap(([, attributes]) => {
    const url = attributes?.match(/(?:^|\s)url="([^"]+)"/)?.[1];
    const source = attributes?.match(/(?:^|\s)data-source-url="(collection:\/\/[a-f\d-]+)"/i)?.[1];
    if (!url || !source) return [];
    return [{ ...notionPageRef(url), source, inline: /(?:^|\s)inline="true"/.test(attributes ?? '') }];
  });
}

function sourceMatches(left: string | undefined, right: string): boolean {
  return Boolean(left?.startsWith('collection://') && notionId(left) === notionId(right));
}

async function rootPage(api: NotionMcp, root: string): Promise<RemotePage> {
  const page = await api.fetch(root);
  if (page.id !== root) throw new NotionError('resource_outside_target');
  pageBody(page);
  return page;
}

async function navigationPage(api: NotionMcp, id: string, root: string): Promise<RemotePage> {
  const page = await api.fetch(id);
  if (page.id !== id || !page.ancestorIds?.includes(root)) throw new NotionError('resource_outside_target');
  pageBody(page);
  return page;
}

function verifyLinkedSource(page: RemotePage, source: string): void {
  if (!databaseLinks(page).some(link => link.inline && sourceMatches(link.source, source))) {
    throw new NotionError('workspace_layout_needs_setup');
  }
}

export async function discoverResearchWorkspace(api: NotionMcp, connection: Connection & { workspace: NonNullable<Connection['workspace']> },
  guard: () => void): Promise<ResearchWorkspaceBinding> {
  const root = await rootPage(api, connection.root);
  guard();
  const childPages = [...pageBody(root).matchAll(/<page\s+url="([^"]+)"[^>]*>\s*([^<]+?)\s*<\/page>/g)];
  const findChild = (title: string) => {
    const matches = childPages.filter(([, , name]) => name?.trim() === title);
    if (matches.length !== 1) throw new NotionError('workspace_layout_needs_setup');
    return notionPageRef(matches[0]![1]).id;
  };
  const pages = { stocks: findChild('我的关注'), analyses: findChild('近期动态'), reviews: findChild('待复判') };
  const [stocks, analyses, reviews] = await Promise.all([
    navigationPage(api, pages.stocks, connection.root),
    navigationPage(api, pages.analyses, connection.root),
    navigationPage(api, pages.reviews, connection.root),
  ]);
  verifyLinkedSource(stocks, connection.workspace.stocks.source);
  verifyLinkedSource(analyses, connection.workspace.analyses.source);
  const reviewLinks = databaseLinks(reviews).filter(link => link.inline);
  if (reviewLinks.length !== 1) throw new NotionError('workspace_layout_needs_setup');
  const reviewSource = reviewLinks[0]!.source;
  const canonical = databaseLinks(root).filter(link => !link.inline && sourceMatches(link.source, reviewSource));
  if (canonical.length !== 1) throw new NotionError('workspace_layout_needs_setup');
  return { pages, reviewSource, reviewDatabase: canonical[0]!.id };
}

function requireSchema(db: DatabaseRef, schema: Record<string, string>, relations: Record<string, string> = {}): void {
  for (const [key, type] of Object.entries(schema)) {
    if (db.fields[key]?.type !== type) throw new NotionError('workspace_schema_needs_repair');
  }
  for (const [key, source] of Object.entries(relations)) {
    if (!sourceMatches(db.fields[key]?.targetSource, source)) throw new NotionError('workspace_schema_needs_repair');
  }
}

export async function loadResearchDatabases(api: NotionMcp, connection: Connection & { workspace: NonNullable<Connection['workspace']> }, binding: ResearchWorkspaceBinding): Promise<WorkspaceDatabases> {
  const [stocks, analyses, reviews] = await Promise.all([
    api.database(connection.workspace.stocks.id, connection.workspace.stocks, connection.root),
    api.database(connection.workspace.analyses.id, connection.workspace.analyses, connection.root),
    api.database(binding.reviewDatabase, undefined, connection.root, Object.keys(reviewFields)),
  ]);
  if (!sourceMatches(reviews.source, binding.reviewSource)) throw new NotionError('workspace_schema_needs_repair');
  requireSchema(stocks, { 名称: 'title', 市场: 'text', 代码: 'text', 关注状态: 'select', 最新摘要: 'text', 研究时间: 'date' });
  requireSchema(analyses, {
    标题: 'title', 类型: 'text', 摘要: 'text', 研究时间: 'date', 数据截至: 'date', 股票: 'relation',
  }, { 股票: stocks.source });
  requireSchema(reviews, reviewFields, { 股票: stocks.source, 原判断: analyses.source, 新证据: analyses.source });
  return { stocks, analyses, reviews };
}

export async function researchWorkspaceOverview(api: NotionMcp, root: string, binding: ResearchWorkspaceBinding,
  databases: WorkspaceDatabases, guard: () => void) {
  const home = await rootPage(api, root);
  guard();
  const pages = await Promise.all(sections.map(async section => {
    const page = await navigationPage(api, binding.pages[section.key], root);
    verifyLinkedSource(page, databases[section.key].source);
    return { name: typeof page.properties.title === 'string' ? page.properties.title.slice(0, 120) : section.title,
      url: notionPageRef(page.url).url, purpose: section.purpose };
  }));
  return { kind: 'overview' as const, source: 'notion_live' as const, complete: true,
    home: { name: typeof home.properties.title === 'string' ? home.properties.title.slice(0, 120) : '研究工作台',
      url: notionPageRef(home.url).url },
    pages };
}
