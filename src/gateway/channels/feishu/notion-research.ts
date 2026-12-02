import type { RunArchiveRequest } from '../../../integrations/notion/archive-requests.js';
import type { NotionArchiveService } from '../../../integrations/notion/service.js';
import { digest, NotionError } from '../../../integrations/notion/types.js';

type BoundResearch = NonNullable<ReturnType<NotionArchiveService['bindResearch']>>;
type WriteIntent = { kind: 'save'; recordId?: string } | { kind: 'retry'; recordId: string } |
  { kind: 'watch'; security: string; state: '观察' | '重点关注' | '暂停跟踪' | '归档' };

const latestReport = '(?:刚才|刚刚|上一份|上一次|上次|这份|这次|本次)(?:的|那份)?(?:分析报告|研究报告|分析|研究|报告)';
const save = '(?:保存|存档|归档|存)';
const notion = '(?:到|至|进|在)\\s*Notion(?:\\s*(?:研究档案|研究工作台|工作台))?';
const saveLatest = new RegExp(`^(?:${save}\\s*${latestReport}(?:\\s*${notion})?|(?:把|将)?\\s*${latestReport}\\s*${save}(?:\\s*${notion})?)$`, 'i');

/** A write can only target the record or state requested in the current inbound message. */
export function notionWriteIntent(text: string): WriteIntent | undefined {
  const command = text.trim().replace(/^(?:(?:请|帮我|麻烦你?|给我)\s*)+/u, '').replace(/[。！!]+$/u, '').trim();
  if (saveLatest.test(command) || /^save (?:the |my )?(?:last|latest|previous) (?:research|analysis|report)(?: to notion)?$/i.test(command)) {
    return { kind: 'save' };
  }
  const record = /^(保存(?:研究|分析|报告|记录)?|归档(?:研究|分析|报告|记录)?|重试(?:归档|同步)|重试)\s*(ek-[a-f0-9]{32})(?:\s*(?:到|至)\s*Notion)?$/i.exec(command);
  if (record) return { kind: record[1]!.startsWith('重试') ? 'retry' : 'save', recordId: record[2]!.toLowerCase() };
  const watch = /^(?:把|将)?\s*(?:(SH|SZ|BJ):(\d{6})|(\d{6})\.(SH|SZ|BJ))\s*(?:设为|设置为|改为|标记为)\s*(观察|重点关注|暂停跟踪|归档)$/i.exec(command);
  if (watch) {
    const state = watch[5];
    if (state === '观察' || state === '重点关注' || state === '暂停跟踪' || state === '归档') {
      return { kind: 'watch', security: `${(watch[1] ?? watch[4])!.toUpperCase()}:${watch[2] ?? watch[3]}`, state };
    }
  }
}

/** Recognize ambiguous requests as separate turns, without granting a write. */
export function mentionsArchiveWrite(text: string): boolean {
  if (/^(?:请\s*|帮我\s*)?(?:查|看|读取|列出|搜索|检索|回顾|比较)/u.test(text.trim())) return false;
  return /(?:保存|存档|归档|存到).{0,36}(?:分析|研究|报告|notion)|(?:这份|刚才|刚刚|上次|那份).{0,36}(?:保存|存档|归档|存到)|(?:重试|重新).{0,12}(?:归档|同步)/isu.test(text);
}

export function bindResearchTools(research: BoundResearch, intent?: WriteIntent): RunArchiveRequest {
  return async (request, signal) => {
    if (signal?.aborted) throw new NotionError('archive_request_cancelled');
    switch (request.kind) {
      case 'find':
        return { source: 'current_chat', items: request.selection === 'latest' ? [research.latest()] : research.recent() };
      case 'save': {
        if (intent?.kind !== 'save') throw new NotionError('explicit_save_required');
        const selected = intent.recordId ?? research.latest().recordId;
        if (selected !== request.recordId) throw new NotionError('research_selection_mismatch');
        return research.save(selected);
      }
      case 'sync':
        if (request.action === 'status') return research.syncStatus(request.recordId);
        if (intent?.kind !== 'retry' || intent.recordId !== request.recordId) throw new NotionError('explicit_retry_required');
        return research.retry(intent.recordId);
      case 'query': {
        const { security, from, to, recordKind, cursor, limit } = request;
        if (from && to && from > to) throw new NotionError('invalid_query_date');
        return research.query({ security, from: from && `${from}T00:00:00+08:00`, to: to && `${to}T23:59:59.999+08:00`,
          kind: recordKind, cursor, limit });
      }
      case 'read': {
        const page = await research.read(request.recordId, signal);
        if (signal?.aborted) throw new NotionError('archive_request_cancelled');
        const whole = page.content.match(/<content>([\s\S]*)<\/content>/)?.[1];
        if (whole === undefined) throw new NotionError('archive_content_unavailable');
        const hash = digest(whole);
        const [offset, expectedHash] = request.cursor?.split(':') ?? ['0'];
        if (expectedHash && hash !== expectedHash) throw new NotionError('read_result_changed');
        const start = Number(offset);
        if (start > whole.length) throw new NotionError('invalid_read_cursor');
        let end = Math.min(whole.length, start + 12_000);
        if (/[\uD800-\uDBFF]/.test(whole[end - 1] ?? '')) end--;
        const hasMore = end < whole.length;
        return { source: page.source, recordId: page.recordId, url: page.url, fetchedAt: page.fetchedAt,
          content: whole.slice(start, end), remoteComplete: page.complete, complete: page.complete && !hasMore,
          ...(hasMore ? { nextCursor: `${end}:${hash}` } : {}) };
      }
      case 'watch':
        if (!request.state) return research.watchStatus(request.security, signal);
        if (intent?.kind !== 'watch' || intent.state !== request.state || intent.security !== request.security) throw new NotionError('explicit_watch_change_required');
        return research.setWatchState(request.security, request.state, signal);
    }
  };
}
