import { z } from 'zod';
import { digest, originalHash, ownerFor, researchSchema, type ArchiveCaller, type ResearchRecord } from './types.js';

export type ResearchTurn = {
  messages: ReadonlyArray<{ id?: string; text: string }>;
  answer: string;
  completed: boolean;
  toolCalls: ReadonlyArray<{ tool: string; args: Record<string, unknown>; result: string }>;
};

const financeTools = /^(?:a_share_analysis|technical_analysis|market_sentiment_analysis|get_(?:financials|market_data|key_ratios|historical_key_ratios|earnings|stock_prices?|income_statements|balance_sheets|cash_flow_statements|all_financial_statements|company_news|filings|financial_segments|insider_trades|institutional_holdings))$/;
const financeRequest = /(?:(?:股票|股价|财报|公司|行业|大盘|基本面|技术面|估值|证券|行情|[0368]\d{5}\.(?:SH|SZ|BJ)).{0,20}(?:研究|分析|比较|复盘|跟进|怎么看)|(?:研究|分析|比较|复盘|跟进).{0,20}(?:股票|股价|财报|公司|行业|大盘|基本面|技术面|估值|证券|行情|[0368]\d{5}\.(?:SH|SZ|BJ))|\b(?:research|analy[sz]e|compare)\b.{0,45}\b(?:stocks?|companies|earnings|market|valuation)\b)/isu;
const secret = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\bBearer\s+[\w.-]{16,}|\b(?:[a-z0-9]+[_ -])*(?:api[_ -]?key|(?:client|app)[_ -]?secret|(?:access|refresh|bearer|tushare|bot)[_ -]?token|archive[_ -]?key|token)["'`]?\s*[:=：]\s*["'`]?[^\s"'`]{12,}/i;
const toolSecurity = z.object({ ts_code: z.string(), name: z.string(), type: z.string().optional() });
const toolData = z.object({ data: z.object({ status: z.string(), stock: toolSecurity.optional(), asset: toolSecurity.optional() }) });

function researchSecurities(turn: ResearchTurn): ResearchRecord['securities'] {
  const securities = new Map<string, ResearchRecord['securities'][number]>();
  const indices = new Set<string>();
  const add = (code: string, name: string) => {
    const match = /^(\d{6})\.(SH|SZ|BJ)$/i.exec(code);
    if (!match || securities.size >= 20) return;
    const symbol = match[1]!;
    const market = match[2]!.toUpperCase();
    const key = `${market}:${symbol}`;
    if (!securities.has(key)) securities.set(key, { market, symbol, name: name.trim().slice(0, 500) || symbol });
  };
  for (const call of turn.toolCalls) {
    if (call.tool !== 'a_share_analysis' && call.tool !== 'technical_analysis') continue;
    try {
      const parsed = toolData.safeParse(JSON.parse(call.result));
      if (!parsed.success || !['ok', 'partial'].includes(parsed.data.data.status)) continue;
      const security = parsed.data.data.stock ?? parsed.data.data.asset;
      if (security?.type === 'index') indices.add(security.ts_code.toUpperCase());
      else if (security) add(security.ts_code, security.name);
    } catch { /* Non-JSON tool results carry no verified security identity. */ }
  }
  for (const text of [...turn.messages.map(message => message.text), turn.answer]) {
    for (const match of text.matchAll(/(?<!\w)\d{6}\.(?:SH|SZ|BJ)(?!\w)/gi)) {
      const code = match[0].toUpperCase();
      if (!indices.has(code)) add(code, code);
    }
  }
  return [...securities.values()];
}

function reportSection(answer: string, headings: RegExp): string | undefined {
  const lines = answer.split(/\r?\n/);
  const start = lines.findIndex(line => headings.test(line));
  if (start < 0) return undefined;
  const section = lines.slice(start + 1);
  const end = section.findIndex(line => /^\s*#{1,6}\s+/.test(line));
  return section.slice(0, end < 0 ? undefined : end).join('\n').trim().slice(0, 1000) || undefined;
}

export function isResearchTurn(turn: ResearchTurn): boolean {
  if (turn.toolCalls.some(call => ['notion_find_research_to_save', 'notion_save_research', 'notion_archive_sync', 'notion_archive_watch'].includes(call.tool))) return false;
  return turn.toolCalls.some(call => financeTools.test(call.tool) ||
    call.tool === 'spawn_subagent' && ['analysis', 'technical-analysis'].includes(String(call.args.subagent_type))) ||
    !turn.toolCalls.some(call => call.tool.startsWith('notion_')) && turn.messages.some(message => financeRequest.test(message.text));
}

export function formResearchRecord(caller: ArchiveCaller, id: string, turn: ResearchTurn, now: number): ResearchRecord | undefined {
  const question = turn.messages.map(message => message.text).join('\n');
  if (!turn.completed || !turn.answer.trim() || turn.messages.some(message => !message.id) ||
      secret.test(question) || secret.test(turn.answer)) return undefined;

  const messages = [...new Map(turn.messages.map(({ id, text }) => [id!, { id: id!, text }])).values()];
  const owner = ownerFor(caller);
  const securities = researchSecurities(turn);
  const kind = /(?:动态跟进|跟进(?:这只|该股|股票|近况)|近期动态)/.test(question) ? '动态跟进' :
    securities.length > 1 ? '比较研究' : turn.toolCalls.some(call => call.tool === 'a_share_analysis') ? '个股分析' :
    turn.toolCalls.some(call => call.tool === 'technical_analysis') ? '技术分析' : '研究分析';
  const dates = new Set([...turn.answer.matchAll(/(?:数据截至|数据截止|data as of)\s*[:：]?\s*(\d{4}-\d{2}-\d{2})/gi)]
    .map(match => match[1]!).filter(date => z.iso.date().safeParse(date).success));
  const sources = [...new Set([...turn.answer.matchAll(/https?:\/\/[^\s<>\])，。；）]+/gi)]
    .map(match => match[0]).filter(url => z.url().safeParse(url).success))].slice(0, 100);
  const original = { messages, answer: turn.answer };
  const record = researchSchema.safeParse({
    ...original, originalHash: originalHash(original), schemaVersion: 1, status: 'completed', owner, sourceChat: caller.chatId,
    id,
    researchedAt: new Date(now).toISOString(), title: messages[0]?.text.trim().replace(/\s+/g, ' ').slice(0, 100), kind, securities, sources,
    summary: reportSection(turn.answer, /^\s*#+\s*(?:摘要|结论|核心判断|Summary|Conclusion)(?:\s|$)/i),
    basis: reportSection(turn.answer, /^\s*#+\s*(?:依据|证据|Evidence)(?:\s|$)/i),
    risks: reportSection(turn.answer, /^\s*#+\s*(?:主要风险|风险(?:提示)?|Risks?)(?:\s|$)/i),
    dataGaps: reportSection(turn.answer, /^\s*#+\s*(?:数据(?:缺口|限制)|限制|Limitations)(?:\s|$)/i),
    dataAsOf: dates.size === 1 ? [...dates][0] : undefined,
  });
  return record.success ? record.data : undefined;
}

export function researchRecordId(namespace: string, messageId?: string): string | undefined {
  return messageId ? `ek-${digest(JSON.stringify([namespace, messageId])).slice(0, 32)}` : undefined;
}
