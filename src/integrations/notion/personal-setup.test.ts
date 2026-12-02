import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotionStore } from './store.js';
import { NotionOAuth } from './oauth.js';
import { NotionArchiveService } from './service.js';
import { NotionPersonalSetup } from './personal-setup.js';
import { TestNotionServer } from './testing.js';
import type { ArchiveCaller } from './types.js';

const caller: ArchiveCaller = { channel: 'feishu', accountId: 'app', senderId: 'alice', chatId: 'chat-a' };
function fixture(path = ':memory:', remote = new TestNotionServer()) {
  let now = 1_800_000_000_000;
  const store = new NotionStore(path, Buffer.alloc(32, 7).toString('base64'));
  const oauth = new NotionOAuth({ store, now: () => now, redirectUri: 'http://127.0.0.1:17893/callback', fetch: async (input) => {
    const url = String(input);
    if (url.includes('oauth-protected-resource')) return Response.json({ resource: 'https://mcp.notion.com/mcp', authorization_servers: ['https://mcp.notion.com'] });
    if (url.includes('.well-known')) return Response.json({ issuer: 'https://mcp.notion.com', authorization_endpoint: 'https://mcp.notion.com/authorize',
      token_endpoint: 'https://mcp.notion.com/token', registration_endpoint: 'https://mcp.notion.com/register',
      response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
    if (url.endsWith('/register')) return Response.json({ client_id: 'test-client' });
    return Response.json({ access_token: 'secret-access', refresh_token: 'secret-refresh', token_type: 'Bearer',
      expires_in: 3600, workspace_id: 'test-workspace', workspace_name: '测试工作区', user_id: 'test-user' });
  } });
  const archive = new NotionArchiveService({ store, session: async (id) => { await oauth.accessToken(id); return remote.session(); } });
  const personal = new NotionPersonalSetup(store, oauth, archive, () => now);
  const authorize = async (url: string) => oauth.callback(`http://127.0.0.1:17893/callback?state=${new URL(url).searchParams.get('state')}&code=test&iss=https%3A%2F%2Fmcp.notion.com`);
  return { store, remote, oauth, archive, personal, authorize, advance: () => { now += 600_001; } };
}

test('terminal ticket -> real caller -> OAuth -> same-chat confirmation -> initialized binding', async () => {
  const f = fixture();
  try {
    const root = f.remote.root();
    const ticket = await f.personal.issue(root);
    await expect(f.personal.issue(f.remote.root())).rejects.toThrow('setup_in_progress');
    await f.personal.command(caller, 'pair', ticket.ticket);
    expect(() => f.personal.claim(caller, ticket.ticket)).toThrow('invalid_pairing_ticket');
    const url = await f.personal.begin(ticket.id);
    await expect(f.personal.command(caller, 'confirm', ticket.id)).rejects.toThrow('authorization_not_found');
    expect(f.archive.connection(caller)).toBeUndefined();
    await f.authorize(url);
    expect(f.archive.connection(caller)).toBeUndefined();
    expect(await f.personal.command(caller, 'status')).toContain('测试工作区');
    expect(await f.personal.command(caller, 'status')).toContain(root.replaceAll('-', ''));
    for (const other of [{ ...caller, senderId: 'bob' }, { ...caller, chatId: 'other' }, { ...caller, accountId: 'other' }]) {
      await expect(f.personal.command(other, 'confirm', ticket.id)).rejects.toThrow('personal_chat_required');
      await expect(f.personal.command(other, 'status')).rejects.toThrow('personal_chat_required');
    }
    await expect(f.personal.command(caller, 'confirm', 'old-confirmation')).rejects.toThrow('setup_expired_or_missing');
    const confirmReply = await f.personal.command(caller, 'confirm', ticket.id);
    expect(confirmReply).toContain('已完成');
    expect(confirmReply).not.toContain('尚未接入');
    expect(f.archive.connection(caller)?.workspace).toBeDefined();
    await f.personal.command(caller, 'pause');
    expect(f.archive.connection(caller)?.enabled).toBe(false);
    await expect(f.personal.command(caller, 'confirm', ticket.id)).rejects.toThrow('setup_expired_or_missing');
    await f.personal.command(caller, 'disconnect');
    expect(JSON.stringify(f.store.all('secrets'))).not.toContain('secret-access');
    expect(JSON.stringify(f.store.all('secrets'))).not.toContain(ticket.ticket);
  } finally { f.store.close(); }
});

test('expiry, wrong ticket, cancellation and personal enrollment cannot be bypassed', async () => {
  const f = fixture();
  try {
    const ticket = await f.personal.issue(f.remote.root());
    expect(() => f.personal.claim(caller, 'wrong')).toThrow('invalid_pairing_ticket');
    f.advance();
    expect(() => f.personal.claim(caller, ticket.ticket)).toThrow('setup_expired_or_missing');
    const next = await f.personal.issue(f.remote.root()); f.personal.claim(caller, next.ticket);
    f.personal.cancel(next.id);
    const third = await f.personal.issue(f.remote.root());
    expect(() => f.personal.claim({ ...caller, chatId: 'other' }, third.ticket)).toThrow('personal_chat_required');
    f.personal.claim(caller, third.ticket);
    const url = await f.personal.begin(third.id); await f.authorize(url); f.advance();
    expect(await f.personal.command(caller, 'status')).toContain('授权已过期');
    await expect(f.personal.command(caller, 'confirm', third.id)).rejects.toThrow('setup_expired_or_missing');
    expect(f.archive.connection(caller)).toBeUndefined();
  } finally { f.store.close(); }
});

test('gateway and setup processes share enrollment and pending OAuth across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notion-personal-'));
  const path = join(dir, 'archive.sqlite');
  const f = fixture(path);
  const g = fixture(path, f.remote);
  try {
    const ticket = await f.personal.issue(f.remote.root());
    g.personal.claim(caller, ticket.ticket);
    expect(f.personal.paired(ticket.id)).toBe(true);
    const url = await f.personal.begin(ticket.id); await g.authorize(url);
    expect(await g.personal.command(caller, 'status')).toContain('测试工作区');
    const restarted = fixture(path, f.remote);
    try {
      await restarted.personal.command(caller, 'confirm', ticket.id);
      expect(restarted.archive.connection(caller)?.workspace).toBeDefined();
    } finally { restarted.store.close(); }
    expect(f.archive.connection(caller)?.enabled).toBe(true);
  } finally { f.store.close(); g.store.close(); rmSync(dir, { recursive: true }); }
});

test('disconnect remains available without tokens and cancels a pending authorization', async () => {
  const f = fixture();
  try {
    const ticket = await f.personal.issue(f.remote.root()); f.personal.claim(caller, ticket.ticket);
    const url = await f.personal.begin(ticket.id); await f.authorize(url);
    await f.personal.command(caller, 'disconnect');
    await expect(f.personal.command(caller, 'confirm', ticket.id)).rejects.toThrow('setup_expired_or_missing');
    expect(f.archive.connection(caller)).toBeUndefined();
  } finally { f.store.close(); }
});

test('administrator initialization repair resumes an already confirmed binding after expiry, never confirms one', async () => {
  const old = fixture();
  const root = old.remote.root();
  const current = fixture(':memory:', old.remote);
  try {
    const first = await old.personal.issue(root); old.personal.claim(caller, first.ticket);
    await old.authorize(await old.personal.begin(first.id));
    await old.personal.command(caller, 'confirm', first.id);
    const workspace = old.archive.connection(caller)!.workspace!;
    const selection = { stocks: workspace.stocks.id, analyses: workspace.analyses.id };
    const ticket = await current.personal.issue(root); current.personal.claim(caller, ticket.ticket);
    const pending = await current.authorize(await current.personal.begin(ticket.id));
    await expect(current.personal.completeInitialization(selection)).rejects.toThrow('confirmed_binding_required');
    current.oauth.confirm(caller, pending.id);
    await expect(current.personal.completeInitialization(selection)).rejects.toThrow('confirmed_binding_required');
    await current.archive.connect(caller, pending.id, root);
    current.advance();
    await current.personal.completeInitialization(selection);
    expect(current.archive.connection(caller)?.workspace).toEqual(workspace);
    expect(await current.personal.command(caller, 'status')).toContain('数据库已初始化');
    expect(old.remote.databases.size).toBe(2);
    await current.personal.command(caller, 'pause');
    await expect(current.personal.completeInitialization(selection)).rejects.toThrow('confirmed_binding_required');
  } finally { current.store.close(); old.store.close(); }
});
