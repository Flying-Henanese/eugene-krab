import { z } from 'zod';
import { createHash } from 'node:crypto';

const text = z.string().trim().min(1).max(500);

/** Supplied by an authenticated application entry point, never by model arguments. */
export const callerSchema = z.object({
  channel: z.literal('feishu'), accountId: text, senderId: text, chatId: text,
}).strict();
export type ArchiveCaller = z.infer<typeof callerSchema>;

export const researchSchema = z.object({
  schemaVersion: z.literal(1), id: text, owner: text, sourceChat: text,
  status: z.literal('completed'), researchedAt: z.iso.datetime({ offset: true }),
  title: text, kind: text,
  messages: z.array(z.object({ id: text, text: z.string().min(1).max(500_000) }).strict()).min(1).max(100),
  answer: z.string().min(1).max(500_000),
  securities: z.array(z.object({
    market: z.string().regex(/^[A-Z][A-Z0-9._-]{0,29}$/),
    symbol: z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,29}$/), name: text,
  }).strict()).max(20).refine((items) => new Set(items.map((s) => `${s.market}:${s.symbol}`)).size === items.length, 'duplicate_security'),
  summary: z.string().max(10_000).optional(),
  basis: z.string().max(1000).optional(),
  risks: z.string().max(1000).optional(),
  dataGaps: z.string().max(1000).optional(),
  sources: z.array(z.url()).max(100).default([]),
  dataAsOf: z.iso.date().optional(),
  originalHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type ResearchRecord = z.infer<typeof researchSchema>;
export type ResearchInput = z.input<typeof researchSchema>;

export function ownerFor(caller: ArchiveCaller): string {
  const c = callerSchema.parse(caller);
  return digest(JSON.stringify([c.channel, c.accountId, c.senderId]));
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function originalHash(record: Pick<ResearchRecord, 'messages' | 'answer'>): string {
  return digest(JSON.stringify([record.messages, record.answer]));
}

export type SyncState = 'queued' | 'syncing' | 'saved' | 'retryable' | 'needs_repair' | 'paused';
export type SyncResult = {
  recordId: string; state: SyncState; code?: string; url?: string;
};
export type Properties = Record<string, string | number | string[] | null>;
export type RemotePage = {
  id: string; url: string; content: string; properties: Properties; complete: boolean;
  parentSource?: string; ancestorIds?: string[];
};
export type DatabaseRef = {
  id: string; source: string;
  unfilteredView?: string;
  /** Stable property ID -> current MCP property name. */
  fields: Record<string, { id: string; name: string; type: string; targetSource?: string }>;
};
export type Workspace = { stocks: DatabaseRef; analyses: DatabaseRef };
export type RemoteQuery = { pages: RemotePage[]; complete: boolean; notices: string[] };

export class NotionError extends Error {
  constructor(readonly code: string, readonly retryable = false, readonly retryAfterMs?: number) { super(code); }
}

export type ToolDefinition = { name: string; inputSchema: Record<string, unknown> };
export type McpResult = { content?: unknown[]; structuredContent?: unknown; isError?: boolean };

/** External protocol seam; production uses the official Streamable HTTP client. */
export interface NotionSession {
  tools(): Promise<ToolDefinition[]>;
  call(name: string, args: Record<string, unknown>): Promise<McpResult>;
  close(): Promise<void>;
}

export type Connection = {
  id: string; owner: string; chatId: string; root: string; version: number;
  enabled: boolean; workspace?: Workspace;
  identity?: { workspaceId: string; userId: string };
};
