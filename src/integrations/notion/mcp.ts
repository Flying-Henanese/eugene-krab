import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { NotionError, type DatabaseRef, type McpResult, type NotionSession, type Properties, type RemotePage, type ToolDefinition } from './types.js';

export const NOTION_MCP_URL = 'https://mcp.notion.com/mcp';

export type NotionRow = { id: string; url: string; properties: Record<string, unknown> };
export type NotionRowFilter = {
  type: 'property';
  property: string;
  propertyType: 'title' | 'text' | 'select' | 'date' | 'relation';
  operator: 'string_is' | 'string_contains' | 'enum_is' | 'date_is_on_or_after' | 'date_is_on_or_before' | 'relation_contains';
  value: { type: 'exact'; value: string };
};
export type NotionRowFilterGroup = {
  type: 'group';
  operator: 'and' | 'or';
  filters: (NotionRowFilter | NotionRowFilterGroup)[];
};
type RowOptions = {
  filter?: NotionRowFilterGroup;
  sort?: { property: string; direction: 'ascending' | 'descending' }[];
};
type RowPage = { items: NotionRow[]; complete: boolean };
const rowLimit = 100;
const savedViewPageLimit = 3;
const viewConfig = z.object({
  dataSourceUrl: z.string(),
  type: z.literal('table'),
  name: z.string().optional(),
  displayProperties: z.array(z.string()).optional(),
  columnWidths: z.unknown().optional(),
  wrapCells: z.boolean().optional(),
  sorts: z.unknown().optional(),
  icon: z.unknown().optional(),
}).strict();

export async function openNotionSession(token: string): Promise<NotionSession> {
  const client = new Client({ name: 'eugene-krab-notion', version: '1.0.0' }, {
    versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(NOTION_MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
  } catch (error) { await client.close(); throw transportError(error, 'connection_failed'); }
  return {
    tools: async () => (await client.listTools()).tools.map((t) => ({ name: t.name, inputSchema: t.inputSchema })),
    call: async (name, args) => {
      try { return await client.callTool({ name, arguments: args }, { timeout: 30_000 }); }
      catch (error) { throw transportError(error, 'transport_result_unknown'); }
    },
    close: () => client.close(),
  };
}

export function transportError(error: unknown, fallback: string): NotionError {
  if (error instanceof UnauthorizedError) return new NotionError('reconnect_required');
  const parsed = z.object({ code: z.union([z.number(), z.string()]).optional(), status: z.number().optional(),
    data: z.object({ status: z.number().optional(), statusCode: z.number().optional() }).passthrough().optional(),
  }).passthrough().safeParse(error);
  const status = parsed.success ? parsed.data.status ?? parsed.data.data?.status ?? parsed.data.data?.statusCode ?? parsed.data.code : undefined;
  if (status === 401) return new NotionError('reconnect_required');
  if (status === 403 || status === 404) return new NotionError('resource_inaccessible');
  if (status === 429) return new NotionError('rate_limited', true);
  return new NotionError(fallback, true);
}

export function unpack(result: McpResult): Record<string, unknown> {
  let value: unknown = result.structuredContent;
  if (!value) {
    const content = z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).parse(result.content ?? []);
    const texts = content.filter((c) => c.type === 'text' && c.text).map((c) => c.text!);
    if (texts.length !== 1) throw new NotionError('unexpected_mcp_result');
    try { value = JSON.parse(texts[0]!); }
    catch { value = { text: texts[0] }; }
  }
  const object = z.record(z.string(), z.unknown()).parse(value);
  if (result.isError || object.error) {
    const text = JSON.stringify(object);
    if (/\bplan_required\b|full version of Notion MCP/i.test(text)) throw new NotionError('query_plan_required');
    if (/quota|limit reached|upgrade|allowance/i.test(text)) throw new NotionError('query_quota_exhausted');
    if (/401|unauthorized|invalid_grant/i.test(text)) throw new NotionError('reconnect_required');
    if (/429|rate.limit/i.test(text)) throw new NotionError('rate_limited', true);
    if (/403|404|permission|not found|access denied/i.test(text)) throw new NotionError('resource_inaccessible');
    throw new NotionError('remote_tool_error');
  }
  return object;
}

export function resultText(value: Record<string, unknown>): string {
  const text = value.text ?? value.result;
  return typeof text === 'string' ? text : JSON.stringify(value);
}

/** Small protocol adapter; its tools are never bound directly to the financial Agent. */
export class NotionMcp {
  private access: Record<string, { status: string }> = {};
  private filterSchema?: Promise<unknown>;

  private constructor(private session: NotionSession, private definitions: Map<string, ToolDefinition>) {}

  static async create(session: NotionSession): Promise<NotionMcp> {
    const tools = await session.tools();
    const definitions = new Map(tools.map((t) => [t.name.replace(/^notion[-_]/, '').replaceAll('_', '-'), t]));
    const api = new NotionMcp(session, definitions);
    if (definitions.has('get-tool-access')) {
      const access = await api.call('get-tool-access', { tool_names: ['fetch', 'create_database', 'create_pages', 'update_page', 'query_data_sources'] });
      api.access = z.record(z.string(), z.object({ status: z.string() })).parse(access.current_tool_access);
    }
    await api.call('fetch', { id: 'notion://docs/notion-flavored-markdown-spec' });
    return api;
  }

  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const tool = this.definitions.get(name);
    if (!tool) throw new NotionError(`missing_tool:${name}`);
    const key = name.replaceAll('-', '_');
    const status = this.access[key]?.status;
    if (status && !['available', 'available_with_limit'].includes(status)) {
      // Notion reports the restricted rows/SQL mode here even when saved views work.
      if (key === 'query_data_sources' && status === 'plan_required') {
        if (z.object({ mode: z.literal('view') }).safeParse(args.data).success === false) {
          throw new NotionError('query_plan_required');
        }
      } else {
        throw new NotionError(`tool_unavailable:${key}`);
      }
    }
    try { z.fromJSONSchema(tool.inputSchema).parse(args); }
    catch { throw new NotionError(`incompatible_tool_schema:${name}`); }
    const result = unpack(await this.session.call(tool.name, args));
    return result;
  }

  async fetch(id: string): Promise<RemotePage> { return parsePage(await this.call('fetch', { id })); }

  async database(id: string, previous?: DatabaseRef, root?: string, unmarkedFields: readonly string[] = []): Promise<DatabaseRef> {
    const result = await this.call('fetch', { id });
    const text = resultText(result);
    if (root && !hasAncestor(text, root)) throw new NotionError('resource_outside_target');
    const source = text.match(/collection:\/\/[a-f\d-]{32,36}/i)?.[0];
    const match = text.match(/<data-source-state>\s*([\s\S]*?)\s*<\/data-source-state>/);
    if (!source || !match) throw new NotionError('database_schema_unavailable');
    const state = z.object({ schema: z.record(z.string(), z.object({
      name: z.string(), type: z.string(), description: z.string().optional(), dataSourceUrl: z.string().optional(),
    }).passthrough()) }).parse(JSON.parse(match[1]!));
    const fields: DatabaseRef['fields'] = {};
    for (const field of Object.values(state.schema)) {
      const stable = field.description?.match(/^ek:v1:(.+)$/)?.[1] ??
        (unmarkedFields.includes(field.name) ? field.name : undefined);
      if (!stable) continue;
      if (fields[stable]) throw new NotionError('duplicate_field_marker');
      fields[stable] = { id: stable, name: field.name, type: field.type,
        ...(field.dataSourceUrl ? { targetSource: field.dataSourceUrl } : {}) };
    }
    if (previous) {
      if (source !== previous.source) throw new NotionError('data_source_changed');
      for (const [key, field] of Object.entries(previous.fields)) {
        if (!fields[key] || fields[key]!.type !== field.type ||
          (field.targetSource !== undefined && fields[key]!.targetSource !== field.targetSource)) throw new NotionError('schema_needs_repair');
      }
    }
    const views = text.match(/<views>\s*([\s\S]*?)\s*<\/views>/)?.[1] ?? '';
    return { id, source, fields, unfilteredView: findUnfilteredView(views, source) };
  }

  async rows(db: DatabaseRef, options: RowOptions = {}, guard: () => void = () => {}): Promise<RowPage> {
    if (this.access.query_data_sources?.status === 'plan_required') return this.savedViewRows(db, options.sort, guard);
    try {
      return parseRows(await this.queryRows(db.source, options, guard));
    } catch (error) {
      if (!(error instanceof NotionError) || !['query_quota_exhausted', 'query_plan_required'].includes(error.code)) throw error;
      return this.savedViewRows(db, options.sort, guard);
    }
  }

  private async queryRows(source: string, options: RowOptions, guard = () => {}) {
    if (this.access.query_data_sources?.status === 'plan_required') throw new NotionError('query_plan_required');
    guard();
    this.filterSchema ??= this.call('fetch', { id: 'notion://docs/query-data-sources-filter-schema' });
    await this.filterSchema;
    guard();
    return this.call('query-data-sources', { data: { mode: 'rows', data_source_url: source, limit: rowLimit, ...options } });
  }

  private async savedViewRows(db: DatabaseRef, sort: RowOptions['sort'], guard: () => void): Promise<RowPage> {
    const view = db.unfilteredView;
    if (!view) throw new NotionError('workspace_unfiltered_view_required');
    guard();
    const config = await this.call('fetch', { id: view });
    if (findUnfilteredView(resultText(config), db.source, view) !== view) throw new NotionError('workspace_unfiltered_view_required');
    const items = new Map<string, NotionRow>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let complete = false;
    for (let page = 0; page < savedViewPageLimit; page++) {
      guard();
      const result = await this.call('query-data-sources', { data: {
        mode: 'view', view_url: view, page_size: rowLimit, ...(cursor ? { start_cursor: cursor } : {}),
      } });
      const rows = parseRows(result);
      if (rows.items.some(row => items.has(row.id))) break;
      for (const row of rows.items) items.set(row.id, row);
      if (rows.complete) { complete = true; break; }
      const next = result.next_cursor;
      if (hasReadDiagnostics(result) || result.has_more !== true || typeof next !== 'string' || !next || cursors.has(next)) break;
      cursors.add(next);
      cursor = next;
    }
    guard();
    const current = await this.call('fetch', { id: view });
    if (findUnfilteredView(resultText(current), db.source, view) !== view) throw new NotionError('workspace_unfiltered_view_required');
    return { items: sortViewRows([...items.values()], sort), complete };
  }

  async find(source: string, keyName: string, key: string): Promise<RemotePage[]> {
    const result = await this.queryRows(source, {
      filter: { type: 'group', operator: 'and', filters: [{ type: 'property', property: keyName, propertyType: 'text', operator: 'string_is', value: { type: 'exact', value: key } }] },
    });
    if (result.has_more !== false || result.truncated === true || result.notices || result.warnings) {
      throw new NotionError('query_not_complete');
    }
    const rows = z.array(z.record(z.string(), z.unknown())).parse(result.results);
    return rows.map((r) => {
      const props = z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string()), z.null()])).parse(r.properties ?? r);
      if (props[keyName] !== key) throw new NotionError('query_filter_ignored');
      const url = z.string().parse(r.url);
      return { id: notionId(url), url, properties: props, content: '', complete: false };
    });
  }

  properties(db: DatabaseRef, values: Properties): Properties {
    const mapped: Properties = {};
    for (const [key, value] of Object.entries(values)) {
      const field = db.fields[key];
      if (!field) throw new NotionError('schema_needs_repair');
      mapped[field.type === 'date' ? `date:${field.name}:start` : field.name] = value;
    }
    return mapped;
  }
}

export function notionId(value: string): string {
  const match = value.replaceAll('-', '').match(/[a-f\d]{32}(?![a-f\d])/i);
  if (!match) throw new NotionError('invalid_notion_id');
  return match[0]!.toLowerCase();
}

export function notionPageRef(value: unknown): { id: string; url: string } {
  if (typeof value !== 'string') throw new NotionError('invalid_notion_page_link');
  let url: URL;
  try { url = new URL(value); }
  catch { throw new NotionError('invalid_notion_page_link'); }
  if (url.origin !== 'https://app.notion.com' && url.origin !== 'https://www.notion.so' && url.origin !== 'https://notion.so') {
    throw new NotionError('invalid_notion_page_link');
  }
  if (url.username || url.password) throw new NotionError('invalid_notion_page_link');
  return { id: notionId(url.pathname), url: `${url.origin}${url.pathname}` };
}

function findUnfilteredView(text: string, source: string, expected?: string): string | undefined {
  for (const [, url, json] of text.matchAll(/<view\s+url="(?:\{\{)?(view:\/\/[a-f\d-]{32,36})(?:\}\})?"[^>]*>\s*([\s\S]*?)\s*<\/view>/gi)) {
    if (!url || !json || (expected && url !== expected)) continue;
    let config: unknown;
    try { config = JSON.parse(json); }
    catch { continue; }
    const parsed = viewConfig.safeParse(config);
    if (!parsed.success) continue;
    const viewSource = parsed.data.dataSourceUrl.replace(/^\{\{|\}\}$/g, '');
    if (viewSource.startsWith('collection://') && notionId(viewSource) === notionId(source)) return url;
  }
  return undefined;
}

function hasReadDiagnostics(result: Record<string, unknown>): boolean {
  return result.truncated === true ||
    [result.notices, result.warnings].some(value => Array.isArray(value) ? value.length > 0 : Boolean(value));
}

function parseRows(result: Record<string, unknown>): RowPage {
  const rows = z.array(z.record(z.string(), z.unknown())).max(rowLimit).safeParse(result.results);
  if (!rows.success) throw new NotionError('invalid_query_result');
  const items = rows.data.map(row => ({
    ...notionPageRef(row.url),
    properties: z.record(z.string(), z.unknown()).parse(row.properties ?? row),
  }));
  if (new Set(items.map(row => row.id)).size !== items.length) throw new NotionError('invalid_query_result');
  return { items, complete: result.has_more === false && !hasReadDiagnostics(result) };
}

function sortViewRows(items: NotionRow[], sort?: RowOptions['sort']): NotionRow[] {
  return items.sort((left, right) => {
    for (const { property, direction } of sort ?? []) {
      const key = `date:${property}:start`;
      const a = left.properties[key] ?? left.properties[property];
      const b = right.properties[key] ?? right.properties[property];
      if (a === b) continue;
      if (a == null || a === '') return 1;
      if (b == null || b === '') return -1;
      const compare = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
      if (compare) return direction === 'ascending' ? compare : -compare;
    }
    return left.id.localeCompare(right.id);
  });
}

export function parsePage(value: Record<string, unknown>): RemotePage {
  const text = resultText(value);
  const url = typeof value.url === 'string' ? value.url : text.match(/<page url="([^\"]+)"/)?.[1];
  if (!url) throw new NotionError('page_result_missing');
  let props: unknown = value.properties;
  if (!props) {
    const match = text.match(/<properties>\s*([\s\S]*?)\s*<\/properties>/);
    props = match ? JSON.parse(match[1]!) : {};
  }
  return { id: notionId(url), url, content: text,
    parentSource: ancestry(text).match(/<parent-data-source\b[^>]*url="([^\"]+)"/)?.[1],
    ancestorIds: [...ancestry(text).matchAll(/<(?:parent-page|ancestor-\d+-page)\b[^>]*url="([^\"]+)"/g)].map((m) => notionId(m[1]!)),
    properties: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string()), z.null()])).parse(props),
    complete: value.truncated !== true && (value.unknown_block_count === undefined || value.unknown_block_count === 0) &&
      (!Array.isArray(value.unknown_block_ids) || value.unknown_block_ids.length === 0) &&
      !/<unknown(?:\s|>)|truncated|unknown-block|content omitted/i.test(text),
  };
}

export function hasAncestor(text: string, root: string): boolean {
  return [...ancestry(text).matchAll(/<(?:parent-page|ancestor-\d+-page)\b[^>]*url="([^\"]+)"/g)].some((m) => notionId(m[1]!) === root);
}

function ancestry(text: string): string {
  const metadata = text.split(/<content>|<data-source-state>/, 1)[0] ?? '';
  return metadata.match(/<ancestor-path>\s*([\s\S]*?)\s*<\/ancestor-path>/)?.[1] ?? '';
}

export function requirePageTarget(page: RemotePage, source: string, root: string): void {
  if (!page.complete || page.parentSource !== source || !page.ancestorIds?.includes(root)) throw new NotionError('resource_outside_target');
}

export function createdPage(result: Record<string, unknown>): { id: string; url: string } {
  const pages = z.array(z.object({ id: z.string(), url: z.string() }).passthrough()).length(1).parse(result.pages);
  return { id: notionId(pages[0]!.id), url: pages[0]!.url };
}
