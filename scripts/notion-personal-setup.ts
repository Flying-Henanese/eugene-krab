/** Gateway must already be running with the same cwd and Notion environment. */
import { NotionOAuth } from '../src/integrations/notion/oauth.js';
import { NotionArchiveService } from '../src/integrations/notion/service.js';
import { NotionPersonalSetup } from '../src/integrations/notion/personal-setup.js';
import { openNotionStore } from '../src/integrations/notion/runtime.js';
import { NotionError } from '../src/integrations/notion/types.js';

const root = process.argv[2];
if (!root) {
  console.error('Usage: bun run scripts/notion-personal-setup.ts <dedicated-notion-root-url>');
  process.exit(1);
}
const store = openNotionStore();
let id: string | undefined;
let handedOff = false;
const controller = new AbortController();
const abort = () => controller.abort();
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
try {
  const oauth = new NotionOAuth({ store, redirectUri: process.env.NOTION_OAUTH_REDIRECT_URI ?? '' });
  const archive = new NotionArchiveService({ store, session: (grantId) => oauth.session(grantId) });
  const personal = new NotionPersonalSetup(store, oauth, archive);
  const issued = await personal.issue(root); id = issued.id;
  console.log(`在本人飞书测试私聊发送以下一次性命令（10 分钟内完成配对、授权和确认；请勿转发）：\n/notion pair ${issued.ticket}`);
  while (!personal.paired(id)) {
    controller.signal.throwIfAborted();
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
  }
  controller.signal.throwIfAborted();
  const url = await personal.begin(id);
  console.log(`在本机浏览器打开授权链接，然后在原私聊发送 /notion status 核对工作区和目标页面：\n${url}`);
  handedOff = true;
} catch (error) {
  console.error(error instanceof NotionError ? error.code : '配置未完成；请检查本地配置或重新启动。');
  process.exitCode = 1;
} finally {
  if (id && !handedOff) {
    const oauth = new NotionOAuth({ store, redirectUri: process.env.NOTION_OAUTH_REDIRECT_URI! });
    new NotionPersonalSetup(store, oauth, new NotionArchiveService({ store, session: (grantId) => oauth.session(grantId) })).cancel(id);
  }
  process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort);
  store.close();
}
