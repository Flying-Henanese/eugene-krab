import { expect, test } from 'bun:test';
import { NotionStore } from './store.js';
import { NotionArchiveService } from './service.js';
import { NotionWorker, startNotionRuntime, notionListenerConfig } from './runtime.js';
import { TestNotionServer } from './testing.js';
import { originalHash, ownerFor, type ResearchRecord } from './types.js';

test('a worker resumes queued snapshots and cannot start new steps after stop', async () => {
  const store = new NotionStore(':memory:', Buffer.alloc(32, 3).toString('base64'));
  const remote = new TestNotionServer();
  const service = new NotionArchiveService({ store, session: async () => remote.session() });
  const caller = { channel: 'feishu' as const, accountId: 'app', senderId: 'alice', chatId: 'chat-a' };
  const worker = new NotionWorker(service);
  try {
    store.put('grants', 'grant-a', { id: 'grant-a', owner: ownerFor(caller), chatId: caller.chatId, confirmed: true });
    await service.connect(caller, 'grant-a', remote.root()); await service.initialize(caller);
    const messages = [{ id: 'm1', text: '测试问题' }]; const answer = '测试回答';
    const record: ResearchRecord = { schemaVersion: 1, id: 'one', owner: ownerFor(caller), sourceChat: caller.chatId,
      status: 'completed', researchedAt: '2026-11-17T00:00:00+08:00', title: '测试', kind: 'test',
      messages, answer, securities: [], sources: [], originalHash: originalHash({ messages, answer }) };
    service.save(caller, record);
    await worker.tick(); expect(service.status(caller, 'one').state).toBe('saved');
    await worker.stop(); service.save(caller, { ...record, id: 'two' });
    await worker.tick(); expect(service.status(caller, 'two').state).toBe('queued');
  } finally { await worker.stop(); store.close(); }
});

test('a gateway with no Notion settings does not create a downstream runtime', () => {
  expect(startNotionRuntime({})).toBeUndefined();
});


test('callback stays loopback by default and container listening requires an explicit setting', () => {
  expect(notionListenerConfig({})).toEqual({ hostname: '127.0.0.1', port: 17893 });
  expect(notionListenerConfig({ NOTION_OAUTH_BIND_HOST: '0.0.0.0' })).toEqual({ hostname: '0.0.0.0', port: 17893 });
  expect(() => notionListenerConfig({ NOTION_OAUTH_BIND_HOST: 'example.com' })).toThrow();
  expect(() => notionListenerConfig({ NOTION_OAUTH_LISTEN_PORT: '0' })).toThrow();
});
