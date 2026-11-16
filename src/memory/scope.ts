import { createHash } from 'node:crypto';

/** Derived only from the trusted inbound route, never from model arguments. */
export function createMemoryScopeId(route: { channel: string; accountId: string; chatId: string }): string {
  if (![route.channel, route.accountId, route.chatId].every(value => value.trim().length > 0)) {
    throw new Error('Memory scope requires a trusted channel, account and chat');
  }
  return createHash('sha256').update(JSON.stringify([route.channel, route.accountId, route.chatId])).digest('hex');
}

export function assertMemoryScopeId(scopeId: string): void {
  if (!/^[a-f0-9]{64}$/.test(scopeId)) throw new Error('Invalid memory scope');
}
