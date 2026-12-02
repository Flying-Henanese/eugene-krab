import { join } from 'node:path';
import { z } from 'zod';
import { NotionStore } from './store.js';
import { NotionOAuth } from './oauth.js';
import { NotionArchiveService } from './service.js';
import { NotionPersonalSetup } from './personal-setup.js';
import { NotionError } from './types.js';

export class NotionWorker {
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  lastError?: string;

  constructor(private readonly service: NotionArchiveService) {}

  start(): void {
    if (this.timer || this.controller.signal.aborted) return;
    this.timer = setInterval(() => { void this.tick(); }, 5000);
    void this.tick();
  }

  tick(): Promise<void> {
    if (this.running) return this.running;
    if (this.controller.signal.aborted) return Promise.resolve();
    this.running = (async () => {
      for (const caller of this.service.pendingCallers()) {
        if (this.controller.signal.aborted) break;
        await this.service.drain(caller, this.controller.signal);
      }
      this.lastError = undefined;
    })().catch((error: unknown) => {
      this.lastError = error instanceof NotionError ? error.code : 'worker_failed';
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.controller.abort();
    await this.running;
  }
}

export type NotionRuntime = {
  archive: NotionArchiveService; oauth: NotionOAuth; worker: NotionWorker; personal: NotionPersonalSetup; stop(): Promise<void>;
};

/** Shared storage configuration for the gateway and administrator setup process. */
export function openNotionStore(env = process.env, cwd = process.cwd()): NotionStore {
  return new NotionStore(join(cwd, '.dexter', 'notion', 'archive.sqlite'), z.string().min(1).parse(env.NOTION_ARCHIVE_KEY));
}

/** Wildcard listening is opt-in for a container behind a host-loopback port mapping. */
export function notionListenerConfig(env = process.env): { hostname: '127.0.0.1' | '0.0.0.0'; port: number } {
  return {
    hostname: z.enum(['127.0.0.1', '0.0.0.0']).parse(env.NOTION_OAUTH_BIND_HOST ?? '127.0.0.1'),
    port: z.coerce.number().int().min(1024).max(65535).parse(env.NOTION_OAUTH_LISTEN_PORT ?? '17893'),
  };
}

/** The gateway alone owns the callback listener. */
export function startNotionRuntime(env = process.env, cwd = process.cwd()): NotionRuntime | undefined {
  if (!env.NOTION_ARCHIVE_KEY && !env.NOTION_OAUTH_REDIRECT_URI && !env.NOTION_OAUTH_LISTEN_PORT && !env.NOTION_OAUTH_BIND_HOST) return undefined;
  const redirectUri = z.url().parse(env.NOTION_OAUTH_REDIRECT_URI);
  const listener = notionListenerConfig(env);
  const store = openNotionStore(env, cwd);
  try {
    const oauth = new NotionOAuth({ store, redirectUri });
    const archive = new NotionArchiveService({ store, session: (id) => oauth.session(id) });
    const worker = new NotionWorker(archive);
    const expected = new URL(redirectUri);
    const server = Bun.serve({ ...listener, fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== expected.pathname || request.method !== 'GET') return new Response('Not found', { status: 404 });
      const callback = new URL(redirectUri); callback.search = url.search;
      try {
        await oauth.callback(callback.href);
        return new Response('Authorization received. Return to the original private chat to confirm the workspace and destination.', {
          headers: { 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'", 'Referrer-Policy': 'no-referrer' },
        });
      } catch { return new Response('Authorization failed. Start a new connection from the original private chat.', { status: 400, headers: { 'Cache-Control': 'no-store' } }); }
    } });
    worker.start();
    return { archive, oauth, worker, personal: new NotionPersonalSetup(store, oauth, archive), stop: async () => { server.stop(); await worker.stop(); store.close(); } };
  } catch (error) { store.close(); throw error; }
}
