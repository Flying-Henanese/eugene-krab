import { expect, test } from 'bun:test';
import { NotionStore } from './store.js';
import { NotionOAuth } from './oauth.js';
import { ownerFor, type ArchiveCaller } from './types.js';

const caller: ArchiveCaller = { channel: 'feishu', accountId: 'app', senderId: 'alice', chatId: 'chat-a' };

function oauthFixture() {
  const store = new NotionStore(':memory:', Buffer.alloc(32, 5).toString('base64'));
  let now = 1_800_000_000_000;
  let refreshFailure = false;
  let rotation = 0;
  const oauth = new NotionOAuth({ store, now: () => now, redirectUri: 'http://127.0.0.1:17893/callback', fetch: async (input, init) => {
    const url = String(input);
    if (url.includes('oauth-protected-resource')) return Response.json({ resource: 'https://mcp.notion.com/mcp', authorization_servers: ['https://mcp.notion.com'] });
    if (url.includes('.well-known')) return Response.json({ issuer: 'https://mcp.notion.com',
      authorization_endpoint: 'https://mcp.notion.com/authorize', token_endpoint: 'https://mcp.notion.com/token',
      registration_endpoint: 'https://mcp.notion.com/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
    if (url.endsWith('/register')) return Response.json({ client_id: 'test-client' });
    const params = new URLSearchParams(String(init?.body));
    if (params.get('grant_type') === 'refresh_token') {
      if (refreshFailure) throw new Error('network lost after refresh');
      if (params.get('refresh_token') !== `refresh-${rotation}`) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      rotation++;
    }
    return Response.json({ access_token: `access-${rotation}`, token_type: 'Bearer', expires_in: 120,
      refresh_token: `refresh-${rotation}`, workspace_id: 'workspace-test', user_id: 'user-test' });
  } });
  const callbackFor = (url: string) => `http://127.0.0.1:17893/callback?state=${new URL(url).searchParams.get('state')}&code=example&iss=https%3A%2F%2Fmcp.notion.com`;
  return { store, oauth, callbackFor, advance: (ms: number) => { now += ms; }, failRefresh: () => { refreshFailure = true; } };
}

test('OAuth state is single-use and activation requires the initiating owner and chat', async () => {
  const store = new NotionStore(':memory:', Buffer.alloc(32, 5).toString('base64'));
  const oauth = new NotionOAuth({ store, redirectUri: 'http://127.0.0.1:17893/callback', fetch: async (input) => {
    const url = String(input);
    if (url.includes('oauth-protected-resource')) return Response.json({ resource: 'https://mcp.notion.com/mcp', authorization_servers: ['https://mcp.notion.com'] });
    if (url.includes('.well-known')) return Response.json({ issuer: 'https://mcp.notion.com',
      authorization_endpoint: 'https://mcp.notion.com/authorize', token_endpoint: 'https://mcp.notion.com/token',
      registration_endpoint: 'https://mcp.notion.com/register', response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'] });
    if (url.endsWith('/register')) return Response.json({ client_id: 'test-client' });
    return Response.json({ access_token: 'private-token', token_type: 'Bearer', expires_in: 3600,
      refresh_token: 'private-refresh', workspace_id: 'workspace-test', user_id: 'user-test' });
  } });
  try {
    const start = await oauth.begin(caller);
    const url = new URL(start.url);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.has('code_verifier')).toBe(false);
    const callback = `http://127.0.0.1:17893/callback?state=${url.searchParams.get('state')}&code=example&iss=https%3A%2F%2Fmcp.notion.com`;
    const pending = await oauth.callback(callback);
    expect(() => oauth.confirm({ ...caller, senderId: 'bob' }, pending.id)).toThrow('authorization_not_found');
    expect(() => oauth.confirm({ ...caller, chatId: 'different-chat' }, pending.id)).toThrow('authorization_not_found');
    expect(store.get('grants', pending.id)).toBeUndefined();
    oauth.confirm(caller, pending.id);
    expect(store.get<{ owner: string }>('grants', pending.id)?.owner).toBe(ownerFor(caller));
    await expect(oauth.callback(callback)).rejects.toThrow('invalid_or_expired_state');
    expect(JSON.stringify(store.all('secrets'))).not.toContain('private-token');
  } finally { store.close(); }
});

test('expired state and an unexpected issuer are rejected before activation', async () => {
  const f = oauthFixture();
  try {
    const start = await f.oauth.begin(caller);
    const badIssuer = f.callbackFor(start.url).replace('https%3A%2F%2Fmcp.notion.com', 'https%3A%2F%2Fexample.com');
    await expect(f.oauth.callback(badIssuer)).rejects.toThrow('unexpected_authorization_issuer');
    f.advance(601_000);
    await expect(f.oauth.callback(f.callbackFor(start.url))).rejects.toThrow('invalid_or_expired_state');
    expect(f.store.all('grants')).toHaveLength(0);
  } finally { f.store.close(); }
});

test('concurrent token requests share a single rotating refresh and persist its replacement', async () => {
  const f = oauthFixture();
  try {
    const start = await f.oauth.begin(caller);
    const pending = await f.oauth.callback(f.callbackFor(start.url)); f.oauth.confirm(caller, pending.id);
    expect(await f.oauth.accessToken(pending.id)).toBe('access-0');
    f.advance(90_000);
    expect(await Promise.all([f.oauth.accessToken(pending.id), f.oauth.accessToken(pending.id)])).toEqual(['access-1', 'access-1']);
    f.advance(90_000);
    expect(await f.oauth.accessToken(pending.id)).toBe('access-2');
  } finally { f.store.close(); }
});

test('a refresh with an unknown result requires reconnection instead of reusing the old token', async () => {
  const f = oauthFixture();
  try {
    const start = await f.oauth.begin(caller);
    const pending = await f.oauth.callback(f.callbackFor(start.url)); f.oauth.confirm(caller, pending.id);
    f.advance(90_000); f.failRefresh();
    await expect(f.oauth.accessToken(pending.id)).rejects.toThrow('oauth_result_unknown');
    await expect(f.oauth.accessToken(pending.id)).rejects.toThrow('reconnect_required');
  } finally { f.store.close(); }
});
