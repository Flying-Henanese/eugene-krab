/** Repair only an already-confirmed target; never creates or confirms an OAuth grant. */
import { openNotionStore } from '../src/integrations/notion/runtime.js';
import { NotionOAuth } from '../src/integrations/notion/oauth.js';
import { NotionArchiveService } from '../src/integrations/notion/service.js';
import { NotionPersonalSetup } from '../src/integrations/notion/personal-setup.js';
import { NotionError } from '../src/integrations/notion/types.js';

const [stocks, analyses, ...extra] = process.argv.slice(2);
if (!stocks || !analyses || extra.length) {
  console.error('Usage: bun run scripts/notion-personal-initialize.ts <existing-stocks-url-or-id> <existing-analyses-url-or-id>');
  process.exit(1);
}
const store = openNotionStore();
try {
  const oauth = new NotionOAuth({ store, redirectUri: process.env.NOTION_OAUTH_REDIRECT_URI ?? '' });
  const archive = new NotionArchiveService({ store, session: (id) => oauth.session(id) });
  await new NotionPersonalSetup(store, oauth, archive).completeInitialization({ stocks, analyses });
  console.log('既有数据库已校验并复用，初始化完成。请在原飞书私聊发送 /notion status。');
} catch (error) {
  console.error(error instanceof NotionError ? error.code : 'initialization_failed');
  process.exitCode = 1;
} finally { store.close(); }
