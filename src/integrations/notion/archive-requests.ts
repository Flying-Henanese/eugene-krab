import { z } from 'zod';

const recordId = z.string().trim().regex(/^[\w-]{1,100}$/).describe('Record ID returned by a Notion archive tool');
const security = z.string().trim().regex(/^[A-Z][A-Z0-9._-]{0,29}:[A-Z0-9][A-Z0-9._-]{0,29}$/)
  .describe('Canonical MARKET:SYMBOL, for example SH:600519');
const watchState = z.enum(['观察', '重点关注', '暂停跟踪', '归档']);

export const archiveInputs = {
  find: z.strictObject({ selection: z.enum(['latest', 'recent']).describe('Use latest for 刚才; use recent when the report is unclear') }),
  save: z.strictObject({ recordId }),
  sync: z.strictObject({ recordId, action: z.enum(['status', 'retry']).default('status') }),
  query: z.strictObject({
    security: security.optional(), from: z.iso.date().optional(), to: z.iso.date().optional(),
    recordKind: z.string().trim().min(1).max(60).optional(), cursor: z.string().regex(/^\d{1,9}$/).optional(),
    limit: z.number().int().min(1).max(10).default(6),
  }),
  read: z.strictObject({ recordId, cursor: z.string().regex(/^\d{1,9}:[a-f0-9]{64}$/).optional() }),
  watch: z.strictObject({ security, state: watchState.optional().describe('Omit to check the watch status; supply a state for an explicitly requested change') }),
};

export const archiveRequestSchema = z.discriminatedUnion('kind', [
  archiveInputs.find.extend({ kind: z.literal('find') }),
  archiveInputs.save.extend({ kind: z.literal('save') }),
  archiveInputs.sync.extend({ kind: z.literal('sync') }),
  archiveInputs.query.extend({ kind: z.literal('query') }),
  archiveInputs.read.extend({ kind: z.literal('read') }),
  archiveInputs.watch.extend({ kind: z.literal('watch') }),
]);

export type ArchiveRequest = z.infer<typeof archiveRequestSchema>;
export type RunArchiveRequest = (request: ArchiveRequest, signal?: AbortSignal) => Promise<unknown>;
