import type { NotionPersonalSetup } from '../../../integrations/notion/personal-setup.js';
import type { NotionArchiveService } from '../../../integrations/notion/service.js';
import { callerSchema, NotionError } from '../../../integrations/notion/types.js';
import type { WorkspaceRequest } from '../../../integrations/notion/workspace.js';
import type { FeishuInboundMessage } from './types.js';

export type FeishuNotionWorkspace = Pick<NotionArchiveService, 'canReadWorkspace' | 'readWorkspace' | 'bindResearch'>;

export function bindNotionWorkspace(inbound: FeishuInboundMessage, archive?: FeishuNotionWorkspace) {
  if (!archive || inbound.chatType !== 'direct') return undefined;
  const caller = callerSchema.safeParse({ channel: 'feishu', accountId: inbound.accountId,
    senderId: inbound.senderOpenId, chatId: inbound.chatId });
  if (!caller.success || !archive.canReadWorkspace(caller.data)) return undefined;
  return {
    research: archive.bindResearch(caller.data),
    read: (request: WorkspaceRequest, signal?: AbortSignal) => archive.readWorkspace(caller.data, request, signal),
    matches: (message: FeishuInboundMessage) => message.chatType === 'direct' &&
      message.accountId.trim() === caller.data.accountId && message.chatId.trim() === caller.data.chatId &&
      message.senderOpenId?.trim() === caller.data.senderId,
  };
}

/** Consume control messages before logging, queuing or passing text to the model. */
export async function handleNotionFeishuCommand(inbound: FeishuInboundMessage,
  personal: NotionPersonalSetup | undefined, reply: (body: string) => Promise<void>): Promise<boolean> {
  if (!/^\/notion(?:\s|$)/i.test(inbound.body.trim())) return false;
  if (inbound.chatType !== 'direct' || !inbound.senderOpenId) {
    await reply('Notion 配置需要带发送者身份的飞书私聊。'); return true;
  }
  if (!personal) { await reply('Notion 尚未配置，请先由管理员配置本地运行环境。'); return true; }
  const [, command = 'status', argument, ...extra] = inbound.body.trim().split(/\s+/);
  if (extra.length) { await reply('Notion 命令格式错误。'); return true; }
  try {
    await reply(await personal.command({ channel: 'feishu', accountId: inbound.accountId,
      senderId: inbound.senderOpenId, chatId: inbound.chatId }, command.toLowerCase(), argument));
  } catch (error) {
    const code = error instanceof NotionError ? error.code : 'setup_failed';
    await reply(code === 'initialization_ambiguous_databases'
      ? '目标页面存在多组同名研究数据库。请让管理员明确选择要复用的一组后继续初始化；已确认的授权与绑定无需重复。'
      : `Notion 操作未完成（${code}）。请保留此错误码，由管理员检查当前状态后重试。`);
  }
  return true;
}
