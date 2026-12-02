/** Opt-in live test. Uses only synthetic content in the explicitly supplied root. */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { NotionStore } from '../src/integrations/notion/store.js';
import { NotionOAuth } from '../src/integrations/notion/oauth.js';
import { NotionArchiveService } from '../src/integrations/notion/service.js';
import { prepareContent, verifyContent } from '../src/integrations/notion/content.js';
import { ownerFor, originalHash, NotionError, type ResearchRecord } from '../src/integrations/notion/types.js';

const root = process.argv[2];
if (!root) throw new Error('Usage: bun run scripts/notion-phase1-smoke.ts <dedicated-test-root-url>');
const dir = join(process.cwd(), '.dexter', 'notion-smoke');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const keyPath = join(dir, 'test-key');
if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
const store = new NotionStore(join(dir, 'archive.sqlite'), readFileSync(keyPath, 'utf8'));
const redirectUri = 'http://127.0.0.1:17893/callback';
const oauth = new NotionOAuth({ store, redirectUri });
const caller = { channel: 'feishu' as const, accountId: 'synthetic-test-app', senderId: 'local-test-operator', chatId: 'synthetic-test-chat' };
let injectLostResponse = process.argv.includes('--lost-response');
const service = new NotionArchiveService({ store, session: async (id) => {
  const session = await oauth.session(id);
  return { ...session, call: async (name, args) => {
    const result = await session.call(name, args);
    if (injectLostResponse && /create[-_]pages$/.test(name)) {
      injectLostResponse = false;
      throw new NotionError('transport_result_unknown', true);
    }
    return result;
  } };
} });
const rl = createInterface({ input: process.stdin, output: process.stdout });

try {
  if (!service.connection(caller)?.enabled) {
    let complete: (value: { id: string; workspaceId: string; workspaceName?: string }) => void;
    const callback = new Promise<{ id: string; workspaceId: string; workspaceName?: string }>((resolve) => { complete = resolve; });
    const server = Bun.serve({ hostname: '127.0.0.1', port: 17893, fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== '/callback' || request.method !== 'GET') return new Response('Not found', { status: 404 });
      try {
        const pending = await oauth.callback(request.url); complete(pending);
        return new Response('Authorization received. Return to the test console to confirm the workspace.');
      } catch { return new Response('Authorization failed. Restart the test to reconnect.', { status: 400 }); }
    } });
    const timeout = setTimeout(() => { server.stop(); process.exitCode = 1; }, 600_000);
    try {
      const start = await oauth.begin(caller);
      console.log(`Open this authorization link (expires in 10 minutes):\n${start.url}`);
      const pending = await callback;
      console.log(JSON.stringify({ workspace: pending.workspaceName, workspaceId: pending.workspaceId, root }));
      const confirmation = await rl.question('Confirm this workspace and test root? Type yes: ');
      if (confirmation.trim() !== 'yes') throw new NotionError('confirmation_declined');
      oauth.confirm(caller, pending.id);
      await service.connect(caller, pending.id, root);
    } finally { clearTimeout(timeout); server.stop(); }
  }
  await service.initialize(caller);
  const rows = Number(process.argv.find((arg) => arg.startsWith('--rows='))?.split('=')[1] ?? '120');
  if (!Number.isInteger(rows) || rows < 1 || rows > 1000) throw new NotionError('invalid_sample_rows');
  const messages = [{ id: 'sample-question', text: '这是一份合成测试。请保存中文研究、长表格和链接，不代表真实股票或投资判断。' }];
  const answer = `## 合成研究测试\n\n以下所有数值均为测试数据。\n\n| 指标 | 示例值 | 单位 |\n| --- | --- | --- |\n${Array.from({ length: rows }, (_, i) => `| 合成指标 ${i + 1} | ${i + 1}.25 | 亿元 |`).join('\n')}\n\n百分比 30.5%，负数 -12.25 万元。\n\n[Notion 官方文档](https://developers.notion.com/)`;
  const recordId = process.argv.find((arg) => arg.startsWith('--record-id='))?.split('=')[1] ??
    (process.argv.includes('--lost-response') ? 'phase1-lost-response-v1' : 'phase1-synthetic-v1');
  const record: ResearchRecord = { schemaVersion: 1, id: recordId, owner: ownerFor(caller), sourceChat: caller.chatId,
    status: 'completed', researchedAt: '2026-11-17T00:00:00+08:00', title: '第一阶段合成验收（非投资研究）', kind: '合成测试',
    messages, answer, securities: [{ market: 'SYNTHETIC', symbol: 'EK-DEMO', name: '合成证券（测试）' }],
    sources: ['https://developers.notion.com/'], summary: `合成样例；包含中文、${rows} 行表格和链接。`, originalHash: originalHash({ messages, answer }) };
  console.log(JSON.stringify(service.save(caller, record)));
  service.retry(caller, record.id);
  console.log(JSON.stringify(await service.drain(caller)));
  if (service.status(caller, record.id).code === 'transport_result_unknown') {
    service.retry(caller, record.id);
    console.log(JSON.stringify({ reconciliation: await service.drain(caller) }));
  }
  const status = service.status(caller, record.id);
  if (status.state !== 'saved') throw new NotionError(status.code ?? 'not_saved');
  console.log(JSON.stringify(await service.query(caller, { security: 'SYNTHETIC:EK-DEMO' })));
  const readback = await service.read(caller, record.id);
  verifyContent(readback, prepareContent(record));
  console.log(JSON.stringify({ readback: readback.complete, url: status.url }));
  console.log(JSON.stringify(await service.setWatchState(caller, 'SYNTHETIC:EK-DEMO', '重点关注')));
} catch (error) {
  console.error(error instanceof NotionError ? error.code : 'Live test failed; inspect the local test state without exposing credentials.');
  process.exitCode = 1;
} finally { rl.close(); store.close(); }
