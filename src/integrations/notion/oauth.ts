import { discoverOAuthServerInfo } from '@modelcontextprotocol/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { NotionStore } from './store.js';
import { NOTION_MCP_URL, openNotionSession } from './mcp.js';
import { digest, NotionError, ownerFor, type ArchiveCaller, type NotionSession } from './types.js';
import type { ConfirmedGrant } from './service.js';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Metadata = { issuer: string; authorization_endpoint: string; token_endpoint: string; registration_endpoint?: string };
const tokensSchema = z.object({ access_token: z.string().min(1), token_type: z.string(),
  expires_in: z.number().positive().optional(), refresh_token: z.string().optional(),
  user_id: z.string().optional(), workspace_id: z.string().optional(), workspace_name: z.string().nullable().optional(),
}).passthrough();
type Tokens = z.infer<typeof tokensSchema>;
type Credential = { tokens: Tokens; expiresAt?: number; refreshUncertain?: boolean };
type Authorization = { id: string; owner: string; chatId: string; verifier: string; state: string;
  expiresAt: number; metadata: Metadata; clientId: string; used: boolean; completed?: boolean;
  workspaceId?: string; workspaceName?: string; userId?: string };
type Options = { store: NotionStore; redirectUri: string; fetch?: Fetch; now?: () => number };

/** OAuth transactions are not active bindings until confirmed by their original trusted caller. */
export class NotionOAuth {
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private readonly refreshing = new Map<string, Promise<string>>();
  constructor(private readonly options: Options) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    const redirect = new URL(options.redirectUri);
    if (redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(redirect.hostname))) {
      throw new NotionError('https_callback_required');
    }
    if (redirect.username || redirect.password || redirect.search || redirect.hash) throw new NotionError('invalid_callback_uri');
  }

  async begin(caller: ArchiveCaller): Promise<{ id: string; url: string; expiresAt: number }> {
    const owner = ownerFor(caller);
    const { resourceMetadata, authorizationServerMetadata } = await discoverOAuthServerInfo(new URL(NOTION_MCP_URL), {
      fetchFn: this.fetch,
    });
    const metadata = z.object({ issuer: z.literal('https://mcp.notion.com'), authorization_endpoint: z.url(),
      token_endpoint: z.url(), registration_endpoint: z.url().optional(), code_challenge_methods_supported: z.array(z.string()),
    }).parse(authorizationServerMetadata);
    if (resourceMetadata?.resource !== NOTION_MCP_URL || !metadata.code_challenge_methods_supported.includes('S256')) {
      throw new NotionError('invalid_oauth_metadata');
    }
    for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint].filter(Boolean)) {
      if (new URL(endpoint!).origin !== 'https://mcp.notion.com') throw new NotionError('unexpected_oauth_endpoint');
    }
    const clientKey = `client:${digest(this.options.redirectUri)}`;
    const client = await this.options.store.exclusive(clientKey, async () => {
      const cached = this.options.store.getSecret<{ client_id: string }>(clientKey);
      if (cached) return cached;
      if (!metadata.registration_endpoint) throw new NotionError('client_registration_required');
      const response = await this.fetch(metadata.registration_endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_name: 'Eugene Krab', redirect_uris: [this.options.redirectUri],
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new NotionError('client_registration_failed');
      const registered = z.object({ client_id: z.string().min(1), client_secret: z.string().optional() }).parse(await response.json());
      if (registered.client_secret) throw new NotionError('unexpected_confidential_client');
      this.options.store.putSecret(clientKey, registered);
      return registered;
    }, this.now);
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const authorization: Authorization = { id: randomUUID(), owner, chatId: caller.chatId, verifier, state,
      expiresAt: this.now() + 600_000, metadata, clientId: client.client_id, used: false };
    this.options.store.putSecret(`oauth:${digest(state)}`, authorization);
    const url = new URL(metadata.authorization_endpoint);
    const challenge = Buffer.from(digest(verifier), 'hex').toString('base64url');
    Object.entries({ response_type: 'code', resource: NOTION_MCP_URL, client_id: client.client_id,
      redirect_uri: this.options.redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'consent',
    }).forEach(([k, v]) => url.searchParams.set(k, v));
    return { id: authorization.id, url: url.href, expiresAt: authorization.expiresAt };
  }

  async callback(callbackUrl: string): Promise<{ id: string; workspaceId: string; workspaceName?: string; confirmationRequired: true }> {
    const url = new URL(callbackUrl);
    const expected = new URL(this.options.redirectUri);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) throw new NotionError('unexpected_callback');
    const state = url.searchParams.get('state');
    if (!state) throw new NotionError('invalid_or_expired_state');
    const key = `oauth:${digest(state)}`;
    const auth = this.options.store.transaction(() => {
      const auth = this.options.store.getSecret<Authorization>(key);
      if (!auth || auth.used || auth.expiresAt < this.now()) throw new NotionError('invalid_or_expired_state');
      if (url.searchParams.get('iss') !== auth.metadata.issuer) throw new NotionError('unexpected_authorization_issuer');
      auth.used = true; this.options.store.putSecret(key, auth); return auth;
    });
    const code = url.searchParams.get('code');
    if (!code || url.searchParams.has('error')) throw new NotionError('authorization_denied');
    const tokens = await this.exchange(auth.metadata.token_endpoint, {
      grant_type: 'authorization_code', resource: NOTION_MCP_URL, client_id: auth.clientId,
      redirect_uri: this.options.redirectUri, code, code_verifier: auth.verifier,
    });
    if (!tokens.user_id || !tokens.workspace_id) throw new NotionError('connected_identity_unavailable');
    auth.completed = true; auth.workspaceId = tokens.workspace_id; auth.workspaceName = tokens.workspace_name ?? undefined; auth.userId = tokens.user_id;
    this.options.store.transaction(() => {
      this.options.store.putSecret(`authorization:${auth.id}`, auth);
      this.saveTokens(auth.id, tokens);
      this.options.store.remove('secrets', key);
    });
    return { id: auth.id, workspaceId: tokens.workspace_id, workspaceName: tokens.workspace_name ?? undefined, confirmationRequired: true };
  }

  pending(caller: ArchiveCaller, id: string): { workspaceId: string; workspaceName?: string } | undefined {
    const auth = this.options.store.getSecret<Authorization>(`authorization:${id}`);
    if (!auth?.completed || auth.owner !== ownerFor(caller) || auth.chatId !== caller.chatId ||
      auth.expiresAt <= this.now() || !auth.workspaceId) return undefined;
    return { workspaceId: auth.workspaceId, workspaceName: auth.workspaceName };
  }

  confirm(caller: ArchiveCaller, id: string): void {
    const owner = ownerFor(caller);
    const auth = this.options.store.getSecret<Authorization>(`authorization:${id}`);
    if (!auth?.completed || auth.owner !== owner || auth.chatId !== caller.chatId || auth.expiresAt < this.now()) {
      throw new NotionError('authorization_not_found');
    }
    this.options.store.put('grants', id, { id, owner, chatId: caller.chatId, confirmed: true,
      workspaceId: auth.workspaceId, userId: auth.userId } satisfies ConfirmedGrant);
  }

  accessToken(id: string): Promise<string> {
    const existing = this.refreshing.get(id);
    if (existing) return existing;
    const result = this.loadToken(id).finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, result);
    return result;
  }

  private async loadToken(id: string): Promise<string> {
    return this.options.store.exclusive(`token:${id}`, async () => {
      const auth = this.options.store.getSecret<Authorization>(`authorization:${id}`);
      const grant = this.options.store.get<ConfirmedGrant>('grants', id);
      const credential = this.options.store.getSecret<Credential>(`tokens:${id}`);
      if (!grant?.confirmed || !auth || !credential || credential.refreshUncertain) throw new NotionError('reconnect_required');
      if (credential.expiresAt === undefined || credential.expiresAt > this.now() + 60_000) return credential.tokens.access_token;
      if (!credential.tokens.refresh_token) throw new NotionError('reconnect_required');
      // Do not reuse a rotating refresh token after a timeout or process crash.
      this.options.store.putSecret(`tokens:${id}`, { ...credential, refreshUncertain: true });
      const tokens = await this.exchange(auth.metadata.token_endpoint, {
        grant_type: 'refresh_token', resource: NOTION_MCP_URL, client_id: auth.clientId, refresh_token: credential.tokens.refresh_token,
      });
      this.saveTokens(id, { ...credential.tokens, ...tokens });
      return tokens.access_token;
    }, this.now);
  }

  async session(id: string): Promise<NotionSession> {
    let token = await this.accessToken(id);
    let session = await openNotionSession(token);
    const current = async () => {
      const next = await this.accessToken(id);
      if (next !== token) { await session.close(); session = await openNotionSession(next); token = next; }
      return session;
    };
    return { tools: async () => (await current()).tools(), call: async (name, args) => (await current()).call(name, args), close: () => session.close() };
  }

  private saveTokens(id: string, tokens: Tokens): void {
    this.options.store.putSecret(`tokens:${id}`, { tokens,
      ...(tokens.expires_in ? { expiresAt: this.now() + tokens.expires_in * 1000 } : {}),
    } satisfies Credential);
  }

  private async exchange(endpoint: string, values: Record<string, string>): Promise<Tokens> {
    let response: Response;
    try {
      response = await this.fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(values).toString(), signal: AbortSignal.timeout(30_000) });
    } catch { throw new NotionError('oauth_result_unknown'); }
    if (!response.ok) throw new NotionError('reconnect_required');
    const tokens = tokensSchema.parse(await response.json());
    if (tokens.token_type.toLowerCase() !== 'bearer') throw new NotionError('unsupported_token_type');
    return tokens;
  }
}
