import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { NotionStore } from './store.js';
import { NotionMcp, createdPage, notionId, resultText, requirePageTarget } from './mcp.js';
import { prepareContent, verifyContent } from './content.js';
import { discoverResearchWorkspace, loadResearchDatabases, researchWorkspaceOverview, type ResearchWorkspaceBinding } from './workspace-layout.js';
import { queryResearchWorkspace, workspaceRequestSchema, type WorkspaceRequest } from './workspace.js';
import { formResearchRecord, isResearchTurn, researchRecordId, type ResearchTurn } from './research.js';
import { callerSchema, digest, NotionError, originalHash, ownerFor, researchSchema,
  type ArchiveCaller, type Connection, type DatabaseRef, type NotionSession,
  type Properties, type ResearchInput, type ResearchRecord, type SyncResult } from './types.js';

export type ExistingWorkspaceSelection = { stocks: string; analyses: string };
export type ConfirmedGrant = { id: string; owner: string; chatId: string; confirmed: boolean; workspaceId?: string; userId?: string };
type Job = SyncResult & { owner: string; chatId: string; connection: Connection; record: ResearchRecord; hash: string; pageId?: string; nextPollAt?: number };
type Operation = { hash: string; state: 'uncertain' | 'task' | 'done'; taskId?: string; nextPollAt?: number; result?: Record<string, unknown> };
type WatchState = '观察' | '重点关注' | '暂停跟踪' | '归档';
type WatchRequest = { state: WatchState; operationId: string; connectionId: string; version: number; nextPollAt?: number; code?: string; retryable?: boolean };
type Stock = { owner: string; version: number; chatId: string; key: string; id: string; url: string; researchedAt?: string; watchState?: WatchState; pendingWatch?: WatchRequest };
type Options = { store: NotionStore; session: (connectionId: string) => Promise<NotionSession>; now?: () => number };
type ResearchSummary = Pick<ResearchRecord, 'title' | 'researchedAt' | 'kind' | 'securities'> & { recordId: string };

const fields = {
  stocks: { 名称: 'TITLE', 应用键: 'RICH_TEXT', 市场: 'RICH_TEXT', 代码: 'RICH_TEXT',
    关注状态: "SELECT('观察':blue, '重点关注':red, '暂停跟踪':gray, '归档':default)",
    关注理由: 'RICH_TEXT', 个人笔记: 'RICH_TEXT', 最新摘要: 'RICH_TEXT', 研究时间: 'DATE' },
  analyses: { 标题: 'TITLE', 应用键: 'RICH_TEXT', 记录ID: 'RICH_TEXT', 研究时间: 'DATE', 类型: 'RICH_TEXT',
    摘要: 'RICH_TEXT', 原文校验值: 'RICH_TEXT', 数据截至: 'DATE' },
};

function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new NotionError('archive_request_cancelled');
}

/** Caller identity and grant IDs come from trusted entry points. */
export class NotionArchiveService {
  private readonly store: NotionStore;
  private readonly now: () => number;
  private readonly failedCaptures = new Set<string>();
  constructor(private readonly options: Options) { this.store = options.store; this.now = options.now ?? Date.now; }

  async connect(caller: ArchiveCaller, grantId: string, rootUrl: string): Promise<void> {
    const owner = ownerFor(caller);
    const root = notionId(rootUrl);
    const grant = this.store.get<ConfirmedGrant>('grants', grantId);
    if (!grant?.confirmed || grant.owner !== owner || grant.chatId !== caller.chatId) throw new NotionError('grant_not_confirmed');
    await this.store.exclusive(`archive:${owner}`, async () => {
      const before = this.connection(caller);
      const reserved = this.store.get<string>('roots', root);
      if (reserved && reserved !== this.bindingKey(caller)) throw new NotionError('target_owned_by_another_user');
      const session = await this.options.session(grantId);
      try { await (await NotionMcp.create(session)).fetch(root); }
      finally { await session.close(); }
      this.store.transaction(() => {
        const old = this.connection(caller);
        if (JSON.stringify(old) !== JSON.stringify(before)) throw new NotionError('binding_changed');
        const sameIdentity = Boolean(old?.identity && grant.workspaceId && grant.userId &&
          old.identity.workspaceId === grant.workspaceId && old.identity.userId === grant.userId);
        if (old?.root === root && (old.id === grantId || sameIdentity)) {
          this.store.put('connections', this.bindingKey(caller), { ...old, id: grantId, enabled: true });
          for (const job of this.jobs(caller)) {
            if (job.connection.id === old.id && job.connection.version === old.version) {
              job.connection.id = grantId;
              if (job.state === 'paused' || job.code === 'reconnect_required' || job.code === 'oauth_result_unknown') { job.state = 'queued'; delete job.code; }
              this.putJob(job);
            }
          }
          for (const stock of this.watchStocks(old)) {
            stock.pendingWatch!.connectionId = grantId;
            if (['reconnect_required', 'oauth_result_unknown'].includes(stock.pendingWatch!.code ?? '')) delete stock.pendingWatch!.code;
            this.store.put('stocks', this.stockKey(old, stock.key), stock);
          }
          return;
        }
        this.store.put('roots', root, this.bindingKey(caller));
        this.store.put('callers', this.bindingKey(caller), caller);
        this.store.put('connections', this.bindingKey(caller), {
          id: grantId, owner, chatId: caller.chatId, root, enabled: true, version: (old?.version ?? 0) + 1,
          ...(grant.workspaceId && grant.userId ? { identity: { workspaceId: grant.workspaceId, userId: grant.userId } } : {}),
          ...(old?.root === root && old.id === grantId ? { workspace: old.workspace } : {}),
        } satisfies Connection);
        for (const job of this.jobs(caller)) {
          if (job.state !== 'saved') { job.state = 'paused'; job.code = 'binding_changed'; this.putJob(job); }
        }
        if (old) for (const stock of this.watchStocks(old)) {
          this.store.put('paused-watches', stock.pendingWatch!.operationId, { ...stock.pendingWatch, state: 'paused', root: old.root });
          delete stock.pendingWatch;
          this.store.put('stocks', this.stockKey(old, stock.key), stock);
        }
      });
    }, this.now);
  }

  connection(caller: ArchiveCaller): Connection | undefined {
    return this.store.get('connections', this.bindingKey(caller));
  }

  canReadWorkspace(caller: ArchiveCaller): boolean {
    try { this.requireConnection(caller, true); return true; }
    catch (error) {
      if (error instanceof NotionError) return false;
      throw error;
    }
  }

  bindResearch(caller: ArchiveCaller) {
    if (!this.canReadWorkspace(caller)) return undefined;
    const version = this.requireConnection(caller, true).version;
    const namespace = `completed-research:${JSON.stringify([this.bindingKey(caller), version])}`;
    const bodyKey = (id: string) => JSON.stringify([namespace, id]);
    const authorize = () => {
      if (this.requireConnection(caller, true).version !== version) throw new NotionError('binding_changed');
    };
    const recent = () => {
      authorize();
      return this.store.all<ResearchSummary>(namespace)
        .sort((a, b) => b.researchedAt.localeCompare(a.researchedAt) || a.recordId.localeCompare(b.recordId)).slice(0, 10);
    };
    return {
      capture: (turn: ResearchTurn) => {
        if (!isResearchTurn(turn)) return;
        const id = researchRecordId(namespace, turn.messages[0]?.id);
        const record = id && formResearchRecord(caller, id, turn, this.now());
        try {
          const updated = this.store.transaction(() => {
            authorize();
            // A redelivered initiating message never replaces the first completed original.
            if (id && this.store.get<ResearchSummary>(namespace, id)) return false;
            if (!record) {
              this.store.put('latest-research', namespace, { available: false });
              return true;
            }
            const { id: recordId, title, researchedAt, kind, securities } = record;
            this.store.putSecret(bodyKey(recordId), record);
            this.store.put(namespace, recordId, { recordId, title, researchedAt, kind, securities } satisfies ResearchSummary);
            this.store.put('latest-research', namespace, { available: true, recordId });
            return true;
          });
          if (updated) this.failedCaptures.delete(namespace);
        } catch (error) {
          this.failedCaptures.add(namespace);
          throw error;
        }
      },
      recent,
      latest: () => {
        authorize();
        if (this.failedCaptures.has(namespace)) throw new NotionError('latest_research_unavailable');
        const latest = this.store.get<{ available: false } | { available: true; recordId: string }>('latest-research', namespace);
        if (!latest) throw new NotionError('no_completed_research');
        if (!latest.available) throw new NotionError('latest_research_unavailable');
        const summary = this.store.get<ResearchSummary>(namespace, latest.recordId);
        if (!summary) throw new NotionError('record_not_found');
        return summary;
      },
      save: (id: string) => {
        authorize();
        const record = this.store.getSecret<ResearchRecord>(bodyKey(id));
        if (!record) throw new NotionError('record_not_found');
        return this.save(caller, record, version);
      },
      syncStatus: (id: string) => this.status(caller, id, version),
      retry: (id: string) => this.retry(caller, id, version),
      query: (filter: Parameters<NotionArchiveService['query']>[1]) => this.query(caller, filter, version),
      read: async (id: string, signal?: AbortSignal) => {
        if (this.status(caller, id, version).state !== 'saved') throw new NotionError('not_saved');
        return this.read(caller, id, signal);
      },
      setWatchState: (security: string, state: WatchState, signal?: AbortSignal) => this.setWatchState(caller, security, state, version, signal),
      watchStatus: async (security: string, signal?: AbortSignal) => {
        authorize();
        const local = this.watchStatus(caller, security);
        if (local.syncState !== 'saved') return { ...local, source: 'local_pending' as const };
        return this.use(caller, async (api, connection, guard) => {
          if (connection.version !== version) throw new NotionError('binding_changed');
          const stock = this.store.get<Stock>('stocks', this.stockKey(connection, security));
          if (!stock) throw new NotionError('stock_not_found');
          checkSignal(signal); guard();
          const db = await api.database(connection.workspace!.stocks.id, connection.workspace!.stocks, connection.root);
          checkSignal(signal); guard();
          const page = await api.fetch(stock.id);
          checkSignal(signal); guard(); requirePageTarget(page, db.source, connection.root);
          if (!page.complete) throw new NotionError('read_incomplete');
          const state = z.enum(['观察', '重点关注', '暂停跟踪', '归档']).safeParse(page.properties[db.fields['关注状态']!.name]);
          if (!state.success) throw new NotionError('invalid_watch_state');
          return { state: state.data, syncState: 'saved' as const, source: 'notion_live' as const, url: page.url };
        }, true);
      },
    };
  }

  async readWorkspace(caller: ArchiveCaller, input: WorkspaceRequest, signal?: AbortSignal) {
    const request = workspaceRequestSchema.parse(input);
    const checkSignal = () => {
      if (signal?.aborted) throw new NotionError('workspace_query_cancelled');
    };
    checkSignal();
    return this.use(caller, async (api, connection, authorize) => {
      const guard = () => { checkSignal(); authorize(); };
      guard();
      const workspace = connection.workspace;
      if (!workspace) throw new NotionError('not_initialized');
      const initialized = { ...connection, workspace };
      const key = `${this.bindingKey(caller)}:${connection.version}`;
      const saved = this.store.get<ResearchWorkspaceBinding>('research_workspaces', key);
      const binding = saved ?? await discoverResearchWorkspace(api, initialized, guard);
      guard();
      const databases = await loadResearchDatabases(api, initialized, binding);
      guard();
      if (!saved) this.store.put('research_workspaces', key, binding);
      const result = request.kind === 'overview'
        ? await researchWorkspaceOverview(api, connection.root, binding, databases, guard)
        : await queryResearchWorkspace(api, connection.root, databases, request, this.now(), guard);
      guard();
      return result;
    }, true);
  }

  pause(caller: ArchiveCaller): void {
    const connection = this.connection(caller);
    if (!connection) return;
    this.store.put('connections', this.bindingKey(caller), { ...connection, enabled: false });
  }

  disconnect(caller: ArchiveCaller): void {
    const connection = this.connection(caller);
    if (!connection) return;
    this.pause(caller);
    this.store.remove('secrets', `tokens:${connection.id}`);
    this.store.remove('grants', connection.id);
  }

  async initialize(caller: ArchiveCaller, existing?: ExistingWorkspaceSelection): Promise<Connection> {
    const selection = existing ? z.object({ stocks: z.string(), analyses: z.string() }).strict().parse(existing) : undefined;
    return this.use(caller, async (api, connection, guard) => {
      const refs: DatabaseRef[] = [];
      for (const kind of ['stocks', 'analyses'] as const) {
        const title = kind === 'stocks' ? '关注股票' : '分析记录';
        const schema = { ...fields[kind], ...(kind === 'analyses' ? {
          股票: `RELATION('${refs[0]!.source}', DUAL '分析记录')`,
        } : {}) };
        const ddl = `CREATE TABLE (${Object.entries(schema).map(([key, type]) => `"${key}" ${type} COMMENT 'ek:v1:${key}'`).join(', ')})`;
        const selectedId = selection ? notionId(selection[kind]) : undefined;
        const opKey = `init:${connection.root}:${kind}`;
        const args = { parent: { page_id: connection.root }, title, schema: ddl };
        const discover = async (): Promise<Record<string, unknown> | undefined> => {
          const root = await api.fetch(connection.root);
          if (!root.complete) throw new NotionError('initialization_read_incomplete');
          const databases = [...root.content.matchAll(/<database\b[^>]*\surl="([^\"]+)"[^>]*>([^<]*)<\/database>/g)]
            .filter((m) => m[2]?.trim() === title && (!selectedId || notionId(m[1]!) === selectedId));
          if (selectedId && !databases.length) throw new NotionError('initialization_selection_missing');
          if (databases.length > 1) throw new NotionError('initialization_ambiguous_databases');
          if (!databases.length) return undefined;
          const id = notionId(databases[0]![1]!);
          const ref = await api.database(id, undefined, connection.root);
          this.validateDatabase(ref, schema, kind === 'analyses' ? refs[0]!.source : undefined);
          return { databaseId: id };
        };
        // A new deployment must validate existing application databases before creating any.
        const operationKey = `${connection.owner}:${opKey}`;
        if (!this.store.get<Operation>('operations', operationKey)) {
          const existing = await discover(); guard();
          if (existing) this.store.put('operations', operationKey, {
            hash: digest(JSON.stringify(['create-database', args])), state: 'done', result: existing,
          } satisfies Operation);
        }
        const result = await this.write(api, connection, guard, opKey, 'create-database', args, discover);
        const databaseId = typeof result.databaseId === 'string' ? result.databaseId :
          resultText(result).match(/<database\b[^>]*url="(?:\{\{)?([^\"}]+)/)?.[1];
        if (!databaseId) throw new NotionError('database_result_missing');
        if (selectedId && notionId(databaseId) !== selectedId) throw new NotionError('initialization_selection_conflict');
        const previous = kind === 'stocks' ? connection.workspace?.stocks : connection.workspace?.analyses;
        const ref = await api.database(notionId(databaseId), previous, connection.root);
        this.validateDatabase(ref, schema, kind === 'analyses' ? refs[0]!.source : undefined);
        refs.push(ref);
      }
      guard();
      const updated = { ...connection, workspace: { stocks: refs[0]!, analyses: refs[1]! } };
      this.store.put('connections', this.bindingKey(caller), updated);
      return updated;
    });
  }

  private validateDatabase(ref: DatabaseRef, schema: Record<string, string>, stocksSource?: string): void {
    const types: Record<string, string> = { TITLE: 'title', RICH_TEXT: 'text', DATE: 'date', SELECT: 'select', RELATION: 'relation' };
    for (const [name, declaration] of Object.entries(schema)) {
      if (ref.fields[name]?.type !== types[declaration.split('(')[0]!]) throw new NotionError('schema_needs_repair');
    }
    if (stocksSource && ref.fields['股票']?.targetSource !== stocksSource) throw new NotionError('relation_target_needs_repair');
  }

  save(caller: ArchiveCaller, input: ResearchInput, expectedVersion?: number): SyncResult {
    const owner = ownerFor(caller);
    const record = researchSchema.parse(input);
    if (record.owner !== owner || record.sourceChat !== caller.chatId) throw new NotionError('record_owner_mismatch');
    if (record.originalHash !== originalHash(record)) throw new NotionError('original_hash_mismatch');
    prepareContent(record);
    return this.store.transaction(() => {
      const connection = this.requireConnection(caller, true);
      if (expectedVersion !== undefined && connection.version !== expectedVersion) throw new NotionError('binding_changed');
      const existing = this.store.get<Job>('jobs', `${owner}:${record.id}`);
      const hash = digest(JSON.stringify(record));
      if (existing) {
        if (existing.chatId !== caller.chatId) throw new NotionError('record_not_found');
        if (existing.hash !== hash) throw new NotionError('record_id_conflict');
        if (existing.connection.version !== connection.version || existing.connection.id !== connection.id) throw new NotionError('binding_changed');
        return this.publicResult(existing);
      }
      const job: Job = { owner, chatId: caller.chatId, connection, record, hash, recordId: record.id, state: 'queued' };
      this.putJob(job);
      return this.publicResult(job);
    });
  }

  status(caller: ArchiveCaller, recordId: string, expectedVersion?: number): SyncResult {
    const job = this.ownedJob(caller, recordId);
    if (expectedVersion !== undefined && (this.requireConnection(caller, true).version !== expectedVersion ||
        job.connection.version !== expectedVersion)) throw new NotionError('binding_changed');
    return this.publicResult(job);
  }

  retry(caller: ArchiveCaller, recordId: string, expectedVersion?: number): SyncResult {
    return this.store.transaction(() => {
      const job = this.ownedJob(caller, recordId);
      const connection = this.requireConnection(caller, true);
      if (job.connection.id !== connection.id || job.connection.version !== connection.version ||
          expectedVersion !== undefined && connection.version !== expectedVersion) throw new NotionError('binding_changed');
      if (['retryable', 'needs_repair', 'paused'].includes(job.state) && job.code !== 'async_task_pending') {
        job.state = 'queued'; delete job.code; this.putJob(job);
      }
      return this.publicResult(job);
    });
  }

  async drain(caller: ArchiveCaller, signal?: AbortSignal): Promise<SyncResult[]> {
    try { return await this.use(caller, async (api, connection, leaseGuard) => {
      const output: SyncResult[] = [];
      const guard = () => { if (signal?.aborted) throw new NotionError('stopped', true); leaseGuard(); };
      for (const job of this.jobs(caller).filter((j) => this.ready(j))) {
        if (job.connection.version !== connection.version || job.connection.id !== connection.id) {
          job.state = 'paused'; job.code = 'binding_changed'; this.putJob(job); continue;
        }
        try {
          guard(); job.state = 'syncing'; this.putJob(job);
          await this.sync(api, connection, job, guard);
          guard(); job.state = 'saved'; delete job.code;
        } catch (error) {
          this.failJob(job, error);
        }
        this.putJob(job); output.push(this.publicResult(job));
        if (signal?.aborted) break;
      }
      for (const stock of this.watchStocks(connection).filter((s) => this.watchReady(s.pendingWatch))) {
        if (signal?.aborted) break;
        await this.finishWatch(api, connection, guard, stock);
      }
      return output;
    }); } catch (error) {
      if (error instanceof NotionError && error.code === 'busy') return [];
      const connection = this.connection(caller);
      if (connection) for (const stock of this.watchStocks(connection).filter((s) => this.watchReady(s.pendingWatch))) {
        this.failWatch(stock.pendingWatch!, error);
        this.store.put('stocks', this.stockKey(connection, stock.key), stock);
      }
      return this.jobs(caller).filter((j) => this.ready(j)).map((job) => {
        this.failJob(job, error); this.putJob(job); return this.publicResult(job);
      });
    }
  }

  pendingCallers(): ArchiveCaller[] {
    return this.store.all<ArchiveCaller>('callers').filter((c) => {
      const connection = this.connection(c);
      return connection?.enabled && (this.jobs(c).some((j) => this.ready(j)) || this.watchStocks(connection).some((s) => this.watchReady(s.pendingWatch)));
    });
  }

  async query(caller: ArchiveCaller, filter: { security?: string; from?: string; to?: string; kind?: string; cursor?: string; limit?: number } = {}, expectedVersion?: number) {
    const connection = this.requireConnection(caller, true);
    if (expectedVersion !== undefined && connection.version !== expectedVersion) throw new NotionError('binding_changed');
    const limit = z.number().int().min(1).max(100).parse(filter.limit ?? 20);
    const offset = filter.cursor ? z.number().int().min(0).parse(Number(filter.cursor)) : 0;
    for (const date of [filter.from, filter.to]) if (date && !Number.isFinite(Date.parse(date))) throw new NotionError('invalid_query_date');
    const jobs = this.jobs(caller).filter((j) => j.state === 'saved' && j.connection.id === connection.id && j.connection.version === connection.version &&
      (!filter.security || j.record.securities.some((s) => `${s.market}:${s.symbol}` === filter.security)) &&
      (!filter.from || Date.parse(j.record.researchedAt) >= Date.parse(filter.from)) &&
      (!filter.to || Date.parse(j.record.researchedAt) <= Date.parse(filter.to)) &&
      (!filter.kind || j.record.kind === filter.kind))
      .sort((a, b) => Date.parse(b.record.researchedAt) - Date.parse(a.record.researchedAt) || a.recordId.localeCompare(b.recordId));
    const page = jobs.slice(offset, offset + limit);
    return { source: 'local_app_index' as const, coverage: 'records_saved_by_this_application' as const,
      items: page.map((j) => ({ ...this.publicResult(j), title: j.record.title, researchedAt: j.record.researchedAt,
        summary: j.record.summary, metadataAsOf: 'original_research' as const })),
      complete: offset + page.length >= jobs.length,
      nextCursor: offset + page.length < jobs.length ? String(offset + page.length) : undefined };
  }

  async read(caller: ArchiveCaller, recordId: string, signal?: AbortSignal) {
    const job = this.ownedJob(caller, recordId);
    if (!job.pageId) throw new NotionError('not_saved');
    return this.use(caller, async (api, connection, guard) => {
      if (connection.version !== job.connection.version || connection.id !== job.connection.id) throw new NotionError('binding_changed');
      checkSignal(signal); guard(); const page = await api.fetch(job.pageId!); checkSignal(signal); guard();
      requirePageTarget(page, connection.workspace!.analyses.source, connection.root);
      return { ...page, source: 'notion_live' as const, fetchedAt: new Date(this.now()).toISOString(), recordId };
    });
  }

  async setWatchState(caller: ArchiveCaller, security: string, state: WatchState, expectedVersion?: number, signal?: AbortSignal) {
    z.enum(['观察', '重点关注', '暂停跟踪', '归档']).parse(state);
    return this.use(caller, async (api, connection, authorize) => {
      const guard = () => { checkSignal(signal); authorize(); };
      guard();
      if (expectedVersion !== undefined && connection.version !== expectedVersion) throw new NotionError('binding_changed');
      const stock = this.store.get<Stock>('stocks', this.stockKey(connection, security));
      if (!stock) throw new NotionError('stock_not_found');
      if (stock.pendingWatch && stock.pendingWatch.state !== state) throw new NotionError('watch_update_pending');
      if (!stock.pendingWatch) stock.pendingWatch = { state, operationId: randomUUID(), connectionId: connection.id, version: connection.version };
      this.store.put('stocks', this.stockKey(connection, security), stock);
      return this.finishWatch(api, connection, guard, stock);
    }, true);
  }

  watchStatus(caller: ArchiveCaller, security: string) {
    const connection = this.connection(caller);
    if (!connection) throw new NotionError('not_enabled');
    const stock = this.store.get<Stock>('stocks', this.stockKey(connection, security));
    if (!stock) throw new NotionError('stock_not_found');
    if (!connection.enabled && stock.pendingWatch) return { state: stock.pendingWatch.state, syncState: 'paused' as const, code: 'not_enabled' };
    return this.watchResult(stock);
  }

  private async finishWatch(api: NotionMcp, connection: Connection, guard: () => void, stock: Stock) {
    const request = stock.pendingWatch!;
    try {
      if (request.version !== connection.version || request.connectionId !== connection.id) throw new NotionError('binding_changed');
      guard(); const db = await api.database(connection.workspace!.stocks.id, connection.workspace!.stocks, connection.root);
      guard(); requirePageTarget(await api.fetch(stock.id), db.source, connection.root);
      await this.write(api, connection, guard, `watch:${request.operationId}`, 'update-page', {
        page_id: stock.id, command: 'update_properties', properties: api.properties(db, { 关注状态: request.state }),
      }, async () => {
        const read = await api.fetch(stock.id); requirePageTarget(read, db.source, connection.root);
        return read.properties[db.fields['关注状态']!.name] === request.state ? { recovered: true } : undefined;
      }, ['watch', stock.id, request.state]);
      guard(); const read = await api.fetch(stock.id); requirePageTarget(read, db.source, connection.root);
      if (read.properties[db.fields['关注状态']!.name] !== request.state) throw new NotionError('watch_verification_failed');
      stock.watchState = request.state; delete stock.pendingWatch;
    } catch (error) {
      this.failWatch(request, error);
    }
    this.store.put('stocks', this.stockKey(connection, stock.key), stock);
    return this.watchResult(stock);
  }

  private watchResult(stock: Stock) {
    const request = stock.pendingWatch;
    return request ? { state: request.state, syncState: request.code === 'async_task_pending' || !request.code ? 'syncing' as const : request.retryable ? 'retryable' as const : 'needs_repair' as const, code: request.code } :
      { state: stock.watchState, syncState: 'saved' as const, url: stock.url };
  }

  private watchStocks(connection: Connection): Stock[] {
    return this.store.all<Stock>('stocks').filter((s) => s.owner === connection.owner && s.chatId === connection.chatId &&
      s.pendingWatch?.connectionId === connection.id && s.pendingWatch.version === connection.version);
  }

  private watchReady(request: WatchRequest | undefined): boolean {
    return Boolean(request && (!request.code || request.code === 'stopped' || request.code === 'async_task_pending' && (request.nextPollAt ?? 0) <= this.now()));
  }

  private failWatch(request: WatchRequest, error: unknown): void {
    request.code = error instanceof NotionError ? error.code : 'unexpected_failure';
    request.retryable = error instanceof NotionError && error.retryable;
    if (request.code === 'async_task_pending') request.nextPollAt = this.now() + (error instanceof NotionError ? error.retryAfterMs ?? 5000 : 5000);
  }

  private async sync(api: NotionMcp, connection: Connection, job: Job, guard: () => void): Promise<void> {
    const workspace = connection.workspace;
    if (!workspace) throw new NotionError('not_initialized');
    guard(); const stocks = await api.database(workspace.stocks.id, workspace.stocks, connection.root);
    guard(); const analyses = await api.database(workspace.analyses.id, workspace.analyses, connection.root);
    const stockEntries: Stock[] = [];
    for (const security of job.record.securities) {
      const securityKey = `${security.market}:${security.symbol}`;
      const key = this.stockKey(connection, securityKey);
      let stock = this.store.get<Stock>('stocks', key);
      if (!stock) {
        const appKey = digest(`${connection.owner}:${securityKey}`);
        const result = await this.createRow(api, connection, guard, `stock:${securityKey}`, stocks, appKey,
          { 名称: security.name, 市场: security.market, 代码: security.symbol, 关注状态: '观察' });
        stock = { owner: connection.owner, chatId: connection.chatId, version: connection.version, key: securityKey,
          watchState: '观察', ...createdPage(result) };
        this.store.put('stocks', key, stock);
      }
      stockEntries.push(stock);
    }
    const appKey = digest(`${job.owner}:${job.recordId}`);
    const result = await this.createRow(api, connection, guard, `report:${job.recordId}`, analyses, appKey, {
      标题: job.record.title, 记录ID: job.recordId, 研究时间: job.record.researchedAt, 类型: job.record.kind,
      摘要: job.record.summary ?? '摘要待补', 原文校验值: job.record.originalHash,
      ...(job.record.dataAsOf ? { 数据截至: job.record.dataAsOf } : {}),
      股票: JSON.stringify(stockEntries.map((s) => s.url)),
    });
    const page = createdPage(result); job.pageId = page.id; job.url = page.url; this.putJob(job);
    guard(); requirePageTarget(await api.fetch(page.id), analyses.source, connection.root);
    const parts = prepareContent(job.record);
    for (const [index, part] of parts.entries()) {
      const marker = `EK-${job.hash.slice(0, 20)}-${index + 1}`;
      await this.write(api, connection, guard, `content:${job.recordId}:${index}`, 'update-page', {
        page_id: page.id, command: 'insert_content', position: { type: 'end' }, content: `\n\n${part.markdown}\n\n${marker}`,
      }, async () => {
        const read = await api.fetch(page.id);
        if (!read.complete) throw new NotionError('read_incomplete');
        if (!read.content.includes(marker)) return undefined;
        verifyContent(read, [part]); return { recovered: true };
      });
    }
    guard(); verifyContent(await api.fetch(page.id), parts);
    for (const stock of stockEntries) {
      guard(); const remote = await api.fetch(stock.id);
      requirePageTarget(remote, stocks.source, connection.root);
      const dateKey = `date:${stocks.fields['研究时间']!.name}:start`;
      const remoteDate = remote.properties[dateKey];
      const latest = Math.max(Date.parse(stock.researchedAt ?? '') || 0, typeof remoteDate === 'string' ? Date.parse(remoteDate) || 0 : 0);
      if (latest > Date.parse(job.record.researchedAt)) continue;
      await this.write(api, connection, guard, `summary:${job.recordId}:${stock.key}`, 'update-page', {
        page_id: stock.id, command: 'update_properties', properties: api.properties(stocks, {
          最新摘要: job.record.summary ?? '摘要待补', 研究时间: job.record.researchedAt,
        }),
      }, async () => {
        const read = await api.fetch(stock.id);
        const readDate = read.properties[dateKey];
        return typeof readDate === 'string' && Date.parse(readDate) === Date.parse(job.record.researchedAt) &&
          read.properties[stocks.fields['最新摘要']!.name] === (job.record.summary ?? '摘要待补') ? { recovered: true } : undefined;
      }, ['summary', stock.id, job.record.summary ?? '摘要待补', job.record.researchedAt]);
      stock.researchedAt = job.record.researchedAt;
      this.store.put('stocks', this.stockKey(connection, stock.key), stock);
    }
  }

  private async createRow(api: NotionMcp, connection: Connection, guard: () => void, key: string,
    db: DatabaseRef, appKey: string, values: Properties): Promise<Record<string, unknown>> {
    return this.write(api, connection, guard, key, 'create-pages', {
      parent: { data_source_id: db.source.replace('collection://', '') },
      pages: [{ properties: api.properties(db, { ...values, 应用键: appKey }), content: '## 个人复盘\n\n请在此处添加复盘；程序仅追加研究原文，不覆盖本区。' }],
    }, async () => {
      const matches = await api.find(db.source, db.fields['应用键']!.name, appKey);
      if (matches.length !== 1) return undefined;
      return { pages: [{ id: matches[0]!.id, url: matches[0]!.url }] };
    }, ['create-row', db.source, appKey, values]);
  }

  private async write(api: NotionMcp, connection: Connection, guard: () => void, suffix: string, name: string,
    args: Record<string, unknown>, reconcile: () => Promise<Record<string, unknown> | undefined>, identity?: unknown): Promise<Record<string, unknown>> {
    const key = suffix.startsWith('init:') ? `${connection.owner}:${suffix}` : `${connection.owner}:${connection.chatId}:${connection.version}:${suffix}`;
    const hash = digest(JSON.stringify(identity ?? [name, args]));
    let op = this.store.get<Operation>('operations', key);
    if (op && op.hash !== hash) throw new NotionError('operation_input_conflict');
    guard();
    if (op?.state === 'uncertain') {
      const recovered = await reconcile(); guard();
      if (!recovered) throw new NotionError('write_result_needs_reconciliation');
      op = { hash, state: 'done', result: recovered }; this.store.put('operations', key, op);
    }
    if (!op) {
      op = { hash, state: 'uncertain' }; this.store.put('operations', key, op);
      let result: Record<string, unknown>;
      try { result = await api.call(name, args); }
      catch (error) {
        if (error instanceof NotionError && ['rate_limited', 'reconnect_required', 'resource_inaccessible'].includes(error.code)) {
          this.store.remove('operations', key);
        }
        throw error;
      }
      const task = result.async_task;
      if (task) {
        const parsed = z.object({ id: z.string().optional(), task_id: z.string().optional(), poll_after_seconds: z.number().min(0).max(86400).optional() }).passthrough().parse(task);
        const taskId = parsed.task_id ?? parsed.id;
        if (!taskId) throw new NotionError('async_task_id_missing');
        op = { hash, state: 'task', taskId, nextPollAt: this.now() + Math.max(1000, (parsed.poll_after_seconds ?? 5) * 1000) };
      } else op = { hash, state: 'done', result };
      this.store.put('operations', key, op);
    }
    if (op.state === 'task') {
      const wait = (op.nextPollAt ?? 0) - this.now();
      if (wait > 0) throw new NotionError('async_task_pending', true, wait);
      guard(); const task = await api.call('get-async-task', { task_id: op.taskId });
      if (task.status === 'failed') throw new NotionError('async_task_failed');
      if (task.status !== 'succeeded') {
        if (!['queued', 'running', 'retrying'].includes(String(task.status))) throw new NotionError('async_task_unknown_status');
        const delay = Math.max(1000, z.number().min(0).max(86400).parse(task.poll_after_seconds ?? 5) * 1000);
        op.nextPollAt = this.now() + delay; this.store.put('operations', key, op);
        throw new NotionError('async_task_pending', true, delay);
      }
      const result = z.record(z.string(), z.unknown()).parse(task.result);
      op = { hash, state: 'done', result }; this.store.put('operations', key, op);
    }
    if (!op.result) throw new NotionError('operation_result_missing');
    if (op.result.warnings) throw new NotionError('remote_warnings_need_review');
    return op.result;
  }

  private async use<T>(caller: ArchiveCaller, action: (api: NotionMcp, connection: Connection, guard: () => void) => Promise<T>, initialized = false): Promise<T> {
    const owner = ownerFor(caller);
    return this.store.exclusive(`archive:${owner}`, async (leaseGuard) => {
      const connection = this.requireConnection(caller, initialized);
      const guard = () => {
        leaseGuard(); const current = this.requireConnection(caller, initialized);
        if (current.version !== connection.version || current.id !== connection.id) throw new NotionError('binding_changed');
      };
      const session = await this.options.session(connection.id);
      try { return await action(await NotionMcp.create(session), connection, guard); }
      finally { await session.close(); }
    }, this.now);
  }

  private requireConnection(caller: ArchiveCaller, initialized = false): Connection {
    const connection = this.connection(caller);
    if (!connection?.enabled) throw new NotionError('not_enabled');
    const grant = this.store.get<ConfirmedGrant>('grants', connection.id);
    if (!grant?.confirmed || grant.owner !== connection.owner || grant.chatId !== caller.chatId) throw new NotionError('reconnect_required');
    if (initialized && !connection.workspace) throw new NotionError('not_initialized');
    return connection;
  }

  private bindingKey(caller: ArchiveCaller): string { callerSchema.parse(caller); return `${ownerFor(caller)}:${caller.chatId}`; }
  private ready(job: Job): boolean { return ['queued', 'syncing'].includes(job.state) || job.code === 'async_task_pending' && (job.nextPollAt ?? 0) <= this.now(); }
  private failJob(job: Job, error: unknown): void {
    const code = error instanceof NotionError ? error.code : 'unexpected_failure';
    job.code = code;
    job.state = code === 'stopped' ? 'queued' : code === 'not_enabled' ? 'paused' : error instanceof NotionError && error.retryable ? 'retryable' : 'needs_repair';
    if (code === 'async_task_pending') job.nextPollAt = this.now() + (error instanceof NotionError ? error.retryAfterMs ?? 5000 : 5000);
  }
  private jobs(caller: ArchiveCaller): Job[] { const owner = ownerFor(caller); return this.store.all<Job>('jobs').filter((j) => j.owner === owner && j.chatId === caller.chatId); }
  private ownedJob(caller: ArchiveCaller, recordId: string): Job {
    const job = this.store.get<Job>('jobs', `${ownerFor(caller)}:${recordId}`);
    if (!job || job.chatId !== caller.chatId) throw new NotionError('record_not_found');
    return job;
  }
  private putJob(job: Job): void { this.store.put('jobs', `${job.owner}:${job.recordId}`, job); }
  private publicResult(job: Job): SyncResult { return { recordId: job.recordId, state: job.state, code: job.code, ...(job.state === 'saved' ? { url: job.url } : {}) }; }
  private stockKey(c: Connection, security: string): string { return `${c.owner}:${c.root}:${security}`; }
}
