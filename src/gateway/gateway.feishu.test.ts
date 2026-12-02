import { describe, expect, test } from 'bun:test';
import { handleFeishuInbound } from './gateway.js';
import type { GatewayConfig } from './config.js';
import type { FeishuInboundMessage } from './channels/feishu/index.js';
import { buildCompactToolDescriptions, getToolRegistry } from '../tools/registry.js';
import { NotionArchiveService } from '../integrations/notion/service.js';
import { NotionStore } from '../integrations/notion/store.js';
import { TestNotionServer } from '../integrations/notion/testing.js';
import { ownerFor, type ArchiveCaller } from '../integrations/notion/types.js';

type Dependencies = NonNullable<Parameters<typeof handleFeishuInbound>[2]>;

const cfg: GatewayConfig = {
  gateway: { accountId: 'default', logLevel: 'silent' },
  channels: {
    whatsapp: { enabled: false, accounts: {}, allowFrom: [] },
    feishu: {
      enabled: true,
      accounts: {},
      processingCard: { enabled: true, text: '正在分析中，请稍候…' },
    },
  },
  bindings: [],
};

const inbound: FeishuInboundMessage = {
  id: 'om_inbound',
  accountId: 'default',
  chatId: 'oc_chat',
  chatType: 'direct',
  body: '分析这家公司',
};

function createDependencies(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    debugLog: () => {},
    recordSessionMeta: params => ({
      sessionKey: params.sessionKey,
      createdAt: 1,
      updatedAt: 1,
      lastChannel: params.channel,
      lastTo: params.to,
      lastAccountId: params.accountId,
      lastAgentId: params.agentId,
    }),
    resolveAccount: (_config, accountId) => ({
      accountId,
      enabled: true,
      appId: 'cli_test',
      appSecret: 'secret_test',
    }),
    claimSessionForRun: () => true,
    enqueueForSession: () => {},
    runAgentForMessage: async () => '最终回答',
    createProcessingCard: async () => 'om_processing',
    updateProcessingCard: async () => {},
    updateProcessingCardToEmpty: async () => {},
    updateProcessingCardToError: async () => {},
    sendMessage: async () => {},
    ...overrides,
  };
}

describe('Feishu processing card lifecycle', () => {
  test('passes trusted Feishu ownership context into the agent run', async () => {
    let request: Parameters<Dependencies['runAgentForMessage']>[0] | undefined;
    await handleFeishuInbound(cfg, inbound, createDependencies({
      runAgentForMessage: async (nextRequest) => {
        request = nextRequest;
        return 'answer';
      },
    }));

    expect(request?.toolContext).toEqual({
      scheduledTaskCaller: {
        channel: 'feishu',
        accountId: 'default',
        chatId: 'oc_chat',
        agentId: 'default',
      },
    });
  });

  test('does not create another card while the session is busy', async () => {
    let enqueued = 0;
    let created = 0;
    let ran = 0;
    await handleFeishuInbound(cfg, inbound, createDependencies({
      claimSessionForRun: () => false,
      enqueueForSession: () => { enqueued += 1; },
      createProcessingCard: async () => { created += 1; return 'om_processing'; },
      runAgentForMessage: async () => { ran += 1; return 'answer'; },
    }));

    expect(enqueued).toBe(1);
    expect(created).toBe(0);
    expect(ran).toBe(0);
  });

  test('falls back to a standalone answer when card creation fails', async () => {
    let sent = 0;
    await handleFeishuInbound(cfg, inbound, createDependencies({
      createProcessingCard: async () => { throw new Error('create failed'); },
      sendMessage: async params => {
        sent += 1;
        expect(params.body).toBe('最终回答');
      },
    }));

    expect(sent).toBe(1);
  });

  test('falls back to a standalone answer when final card update fails', async () => {
    let sent = 0;
    await handleFeishuInbound(cfg, inbound, createDependencies({
      updateProcessingCard: async () => { throw new Error('update failed'); },
      sendMessage: async () => { sent += 1; },
    }));

    expect(sent).toBe(1);
  });

  test('passes the chat id when updating a processing card so continuations can be sent', async () => {
    let updateChatId = '';
    await handleFeishuInbound(cfg, inbound, createDependencies({
      updateProcessingCard: async params => { updateChatId = params.chatId; },
    }));
    expect(updateChatId).toBe('oc_chat');
  });

  test('terminates the card for empty answers and agent failures', async () => {
    let emptyUpdates = 0;
    await handleFeishuInbound(cfg, inbound, createDependencies({
      runAgentForMessage: async () => '   ',
      updateProcessingCardToEmpty: async () => { emptyUpdates += 1; },
    }));
    expect(emptyUpdates).toBe(1);

    let errorUpdates = 0;
    await handleFeishuInbound(cfg, inbound, createDependencies({
      runAgentForMessage: async () => { throw new Error('agent failed'); },
      updateProcessingCardToError: async () => { errorUpdates += 1; },
    }));
    expect(errorUpdates).toBe(1);
  });
});

test('Notion pairing commands bypass model queues, session history and debug logging', async () => {
  const unexpected = () => { throw new Error('Control message reached agent or history'); };
  const replies: string[] = [];
  await handleFeishuInbound(cfg, { ...inbound, senderOpenId: 'alice', body: '/notion pair private-ticket' }, createDependencies({
    debugLog: unexpected, recordSessionMeta: unexpected, claimSessionForRun: unexpected,
    enqueueForSession: unexpected, runAgentForMessage: async () => unexpected(),
    createProcessingCard: async () => unexpected(),
    sendMessage: async ({ body }) => { replies.push(body); },
  }));
  expect(replies).toHaveLength(1);
  expect(replies.join('')).not.toContain('private-ticket');
});

test('only the bound Feishu caller gets the read-only Notion tools', async () => {
  const callers: unknown[] = [];
  const archive = {
    bindResearch: () => undefined,
    canReadWorkspace: (caller: { accountId: string; senderId: string; chatId: string }) =>
      caller.accountId === 'default' && caller.senderId === 'alice' && caller.chatId === 'oc_chat',
    readWorkspace: async (caller: unknown, request: { kind: string }) => {
      callers.push({ caller, request });
      return { kind: 'overview' as const, source: 'notion_live' as const, complete: true,
        home: { name: '来财', url: 'https://www.notion.so/demo' }, pages: [] };
    },
  };
  const names: string[][] = [];
  const dependencies = createDependencies({
    runAgentForMessage: async request => {
      const tools = getToolRegistry(request.model, request.toolContext).filter(tool => tool.name.startsWith('notion_'));
      names.push(tools.map(tool => tool.name));
      const overview = tools.find(tool => tool.name === 'notion_workspace_overview');
      const descriptions = buildCompactToolDescriptions(request.model, undefined, request.toolContext);
      expect(descriptions.includes('notion_list_reviews')).toBe(Boolean(overview));
      if (overview) expect(JSON.parse(await overview.tool.invoke({})).data.home.name).toBe('来财');
      return '查看完成';
    },
  });
  await handleFeishuInbound(cfg, { ...inbound, senderOpenId: 'alice' }, dependencies, undefined, archive);
  await handleFeishuInbound(cfg, { ...inbound, senderOpenId: 'bob' }, dependencies, undefined, archive);
  await handleFeishuInbound(cfg, { ...inbound, senderOpenId: 'alice', chatId: 'other-chat' }, dependencies, undefined, archive);
  await handleFeishuInbound(cfg, inbound, dependencies, undefined, archive);
  expect(names).toEqual([
    ['notion_workspace_overview', 'notion_list_watched_stocks', 'notion_list_recent_updates', 'notion_list_reviews'], [], [], [],
  ]);
  expect(callers).toEqual([{
    caller: { channel: 'feishu', accountId: 'default', senderId: 'alice', chatId: 'oc_chat' },
    request: { kind: 'overview' },
  }]);
});

test('only the authorized sender can append messages to a running Notion-enabled turn', async () => {
  const archive = {
    bindResearch: () => undefined,
    canReadWorkspace: (caller: { senderId: string }) => caller.senderId === 'alice',
    readWorkspace: async () => ({ kind: 'overview' as const, source: 'notion_live' as const, complete: true,
      home: { name: '来财', url: 'https://www.notion.so/demo' }, pages: [] }),
  };
  let claimed = false;
  const queued: string[] = [];
  const dependencies = createDependencies({
    claimSessionForRun: () => {
      if (claimed) return false;
      claimed = true;
      return true;
    },
    enqueueForSession: (_session, _model, body) => { queued.push(body); },
    createProcessingCard: async () => {
      for (const [senderOpenId, body] of [[undefined, '缺少身份'], ['bob', '不同发送者'], ['alice', '本人补充']]) {
        await handleFeishuInbound(cfg, { ...inbound, senderOpenId, body: body! }, dependencies, undefined, archive);
      }
      return 'om_processing';
    },
  });
  await handleFeishuInbound(cfg, { ...inbound, senderOpenId: 'alice' }, dependencies, undefined, archive);
  expect(queued).toEqual(['本人补充']);
});

test('Feishu can save one completed report, track its sync and read history and personal review', async () => {
  const store = new NotionStore(':memory:', Buffer.alloc(32, 7).toString('base64'));
  const notion = new TestNotionServer();
  const archive = new NotionArchiveService({ store, session: async () => notion.session() });
  const caller: ArchiveCaller = { channel: 'feishu', accountId: 'default', senderId: 'alice', chatId: 'oc_chat' };
  store.put('grants', 'grant', { id: 'grant', owner: ownerFor(caller), chatId: caller.chatId, confirmed: true });
  const send = (id: string, body: string, dependencies: Dependencies, senderOpenId = 'alice') =>
    handleFeishuInbound(cfg, { ...inbound, id, body, senderOpenId }, dependencies, undefined, archive);
  let savedId = '';
  let latestId = '';
  let failDelivery = false;
  const replies: string[] = [];
  const query = '分析股票 600519.SH 的财报';
  const dependencies = createDependencies({
    updateProcessingCard: async ({ body }) => {
      if (failDelivery) throw new Error('simulated card failure');
      replies.push(body);
    },
    sendMessage: async ({ body }) => {
      if (failDelivery) throw new Error('simulated send failure');
      replies.push(body);
    },
    runAgentForMessage: async (request) => {
      const tools = getToolRegistry(request.model, request.toolContext);
      const invoke = async (name: string, args: Record<string, unknown>) => {
        const tool = tools.find(item => item.name === name);
        if (!tool) throw new Error(`Missing tool ${name}`);
        return JSON.parse(await tool.tool.invoke(args)).data;
      };
      if (request.query === query) {
        const answer = '原判断：收入 12.5 亿元。[公告](https://example.com/source)';
        await request.onTurnComplete?.({ messages: [{ id: request.messageId, text: query }], completed: true, answer, toolCalls: [] });
        latestId = (await invoke('notion_find_research_to_save', { selection: 'latest' })).items[0].recordId;
        expect((await invoke('notion_save_research', { recordId: latestId })).error).toBe('explicit_save_required');
        return answer;
      }
      if (request.query === '请帮我把刚才的分析保存到 Notion') {
        const { items } = await invoke('notion_find_research_to_save', { selection: 'latest' });
        savedId = items[0].recordId;
        expect(savedId).toBe(latestId);
        expect((await invoke('notion_save_research', { recordId: 'other-report' })).error).toBe('research_selection_mismatch');
        expect(await invoke('notion_save_research', { recordId: savedId })).toMatchObject({ recordId: savedId, state: 'queued' });
        expect(await request.followUpToolContext?.notionArchive?.({ kind: 'sync', action: 'status', recordId: savedId })).toMatchObject({ state: 'queued' });
        await expect(request.followUpToolContext?.notionArchive?.({ kind: 'save', recordId: savedId })).rejects.toThrow('explicit_save_required');
        return '已排队';
      }
      expect(await invoke('notion_archive_sync', { recordId: savedId })).toMatchObject({ state: 'saved', url: expect.stringContaining('notion.so') });
      expect((await invoke('notion_query_archive', { security: 'SH:600519' })).items).toHaveLength(1);
      expect(await invoke('notion_read_archived_research', { recordId: savedId })).toMatchObject({
        complete: true, content: expect.stringContaining('个人复盘：跟进合同执行。'),
      });
      return '历史已读回';
    },
  });
  try {
    await archive.connect(caller, 'grant', notion.root());
    await archive.initialize(caller);
    await send('m1', query, dependencies);
    expect(replies).toEqual(['原判断：收入 12.5 亿元。[公告](https://example.com/source)']);
    expect(archive.pendingCallers()).toEqual([]);
    await send('m2', '保存刚才的分析', dependencies, 'bob');
    expect(replies.at(-1)).toContain('尚未启用');
    await send('m3', '请帮我把刚才的分析保存到 Notion', dependencies);
    expect(replies.at(-1)).toBe('已排队');
    expect((await archive.drain(caller))[0]?.state).toBe('saved');
    const page = await archive.read(caller, savedId);
    expect(page.content).not.toContain('保存到 Notion');
    notion.pages.get(page.id)!.content += '\n个人复盘：跟进合同执行。';
    await send('m4', '查归档状态和历史', dependencies);
    expect(replies.at(-1)).toBe('历史已读回');
    failDelivery = true;
    await send('m5', query, dependencies);
    expect(() => archive.bindResearch(caller)!.latest()).toThrow('latest_research_unavailable');
  } finally { store.close(); }
});
