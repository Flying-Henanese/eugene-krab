/** Local auth-only harness: no Agent, session history, cron or WhatsApp runtime. */
import { startNotionRuntime } from '../src/integrations/notion/runtime.js';
import { loadGatewayConfig, resolveFeishuAccount } from '../src/gateway/config.js';
import { monitorFeishuChannel } from '../src/gateway/channels/feishu/runtime.js';
import { sendMessageFeishu } from '../src/gateway/channels/feishu/outbound.js';
import { handleNotionFeishuCommand } from '../src/gateway/channels/feishu/notion.js';

const cfg = loadGatewayConfig();
const accountId = cfg.gateway.accountId ?? 'default';
const account = resolveFeishuAccount(cfg, accountId);
if (!account.appId || !account.appSecret) throw new Error('Feishu test credentials are required.');
const appId = account.appId;
const appSecret = account.appSecret;
const notion = startNotionRuntime();
if (!notion) throw new Error('Configure the Notion environment before starting the local test.');
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop); process.once('SIGTERM', stop);
try {
  console.log('本地 Notion 授权测试已启动；仅处理 /notion 命令。');
  await monitorFeishuChannel({ accountId, appId, appSecret, abortSignal: controller.signal,
    onMessage: async (inbound) => {
      await handleNotionFeishuCommand(inbound, notion.personal,
        async (body) => { await sendMessageFeishu({ appId, appSecret, chatId: inbound.chatId, body }); });
    },
  });
} finally {
  controller.abort(); await notion.stop();
  process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
}
