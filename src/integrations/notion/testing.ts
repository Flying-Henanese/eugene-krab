import { z } from 'zod';
import { notionId } from './mcp.js';
import { NotionError, type McpResult, type NotionSession, type Properties } from './types.js';

type Page = { id: string; url: string; content: string; properties: Properties; parent?: string };
type DB = { id: string; source: string; title: string; root: string; schema: Record<string, { name: string; type: string; description: string; dataSourceUrl?: string }> };

/** Deterministic external MCP test server, including committed-but-lost responses. */
export class TestNotionServer {
  pages = new Map<string, Page>();
  databases = new Map<string, DB>();
  failAfter?: string;
  pauseAfter?: () => void;
  quota = false;
  ignoreFilter = false;
  truncated = false;
  warnings = false;
  asyncCreate = false;
  asyncUpdate = false;
  taskState = 'succeeded';
  private taskResult?: Record<string, unknown>;
  private sequence = 1;

  root(): string {
    const id = this.id(); this.pages.set(id, { id, url: `https://www.notion.so/${id}`, content: '', properties: {} }); return id;
  }

  session(): NotionSession {
    return { tools: async () => ['fetch', 'create-database', 'create-pages', 'update-page', 'query-data-sources', 'get-async-task']
      .map((name) => ({ name: `notion-${name}`, inputSchema: { type: 'object' } })),
    call: async (name, args) => {
      const result = this.execute(name.replace(/^notion-/, ''), args);
      this.pauseAfter?.();
      if (this.failAfter === name) { this.failAfter = undefined; throw new NotionError('transport_result_unknown', true); }
      return { structuredContent: result };
    }, close: async () => {} };
  }

  private execute(name: string, args: Record<string, unknown>): Record<string, unknown> {
    if (name === 'fetch') {
      const input = z.string().parse(args.id);
      if (input.startsWith('notion://')) return { text: 'Test Markdown and filter specifications' };
      const id = notionId(input);
      const db = this.databases.get(id) ?? [...this.databases.values()].find((d) => d.source.endsWith(id));
      if (db) return { text: `<database url="https://www.notion.so/${db.id}"><ancestor-path><parent-page url="https://www.notion.so/${db.root}"/></ancestor-path><data-source url="${db.source}"><data-source-state>${JSON.stringify({ schema: db.schema })}</data-source-state></data-source></database>` };
      const page = this.pages.get(id);
      if (!page) throw new NotionError('resource_inaccessible');
      const parent = [...this.databases.values()].find((d) => d.source.endsWith(page.parent ?? 'no-parent'));
      return { ...page, text: `<ancestor-path>${parent ? `<parent-data-source url="${parent.source}"/><ancestor-3-page url="https://www.notion.so/${parent.root}"/>` : ''}</ancestor-path><content>${page.content}</content>`, truncated: this.truncated, unknown_block_count: 0 };
    }
    if (name === 'create-database') {
      const title = z.string().parse(args.title);
      const root = z.object({ page_id: z.string() }).parse(args.parent).page_id;
      const id = this.id(); const source = `collection://${this.id()}`;
      const schema: DB['schema'] = {};
      for (const m of z.string().parse(args.schema).matchAll(/"([^\"]+)"\s+(\w+)(?:\(([^)]*)\))?\s+COMMENT '([^']+)'/g)) {
        schema[m[1]!] = { name: m[1]!, type: ({ RICH_TEXT: 'text', TITLE: 'title', DATE: 'date', SELECT: 'select', RELATION: 'relation' } as Record<string, string>)[m[2]!]!, description: m[4]!, ...(m[2] === 'RELATION' ? { dataSourceUrl: m[3]?.match(/'([^']+)'/)?.[1] } : {}) };
      }
      this.databases.set(id, { id, source, title, root, schema });
      const parent = this.pages.get(root)!;
      parent.content += `\n<database url="https://www.notion.so/${id}">${title}</database>`;
      return { text: `<database url="https://www.notion.so/${id}" />` };
    }
    if (name === 'create-pages') {
      const parent = z.object({ data_source_id: z.string() }).parse(args.parent).data_source_id;
      const input = z.array(z.object({ properties: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string()), z.null()])), content: z.string() })).parse(args.pages)[0]!;
      const id = this.id(); const page = { id, url: `https://www.notion.so/${id}`, parent, ...input };
      this.pages.set(id, page);
      const result = { pages: [{ id, url: page.url }], ...(this.warnings ? { warnings: [{ code: 'test_warning' }] } : {}) };
      if (this.asyncCreate) { this.asyncCreate = false; this.taskResult = result; return { async_task: { id: 'task-test' } }; }
      return result;
    }
    if (name === 'get-async-task') return { status: this.taskState, result: this.taskResult };
    if (name === 'update-page') {
      const page = this.pages.get(z.string().parse(args.page_id))!;
      if (args.command === 'insert_content') page.content += z.string().parse(args.content);
      else Object.assign(page.properties, args.properties);
      const result = { page_id: page.id, ...(this.warnings ? { warnings: [{ code: 'test_warning' }] } : {}) };
      if (this.asyncUpdate) { this.asyncUpdate = false; this.taskResult = result; return { async_task: { id: 'task-watch-test', poll_after_seconds: 2 } }; }
      return result;
    }
    if (name === 'query-data-sources') {
      if (this.quota) return { error: 'quota limit reached' };
      const input = z.object({ data_source_url: z.string(), filter: z.object({ filters: z.array(z.object({
        property: z.string(), value: z.object({ type: z.literal('exact'), value: z.string() }),
      })) }) }).parse(args.data);
      const filter = input.filter.filters[0]!;
      const results = [...this.pages.values()].filter((p) => p.parent === input.data_source_url.replace('collection://', '') &&
        (this.ignoreFilter || p.properties[filter.property] === filter.value.value)).map((p) => ({ ...p.properties, url: p.url }));
      return { results, has_more: this.truncated };
    }
    throw new Error(`Unexpected test-server tool: ${name}`);
  }

  private id(): string { return (this.sequence++).toString(16).padStart(32, '0'); }
}
