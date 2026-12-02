import { expect, test } from 'bun:test';
import { handleNotionFeishuCommand } from './notion.js';
import type { FeishuInboundMessage } from './types.js';
const inbound: FeishuInboundMessage = { accountId: 'app', chatId: 'chat-a', chatType: 'direct', senderOpenId: 'alice', body: '/notion pair secret-ticket' };

test('control messages are consumed even when disabled or missing trusted identity', async () => {
  const replies: string[] = [];
  const reply = async (text: string) => { replies.push(text); };
  expect(await handleNotionFeishuCommand(inbound, undefined, reply)).toBe(true);
  expect(await handleNotionFeishuCommand({ ...inbound, senderOpenId: undefined }, undefined, reply)).toBe(true);
  expect(replies.join('')).not.toContain('secret-ticket');
  expect(await handleNotionFeishuCommand({ ...inbound, body: '普通问题' }, undefined, reply)).toBe(false);
  expect(replies).toHaveLength(2);
});
