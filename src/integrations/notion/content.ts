import { NotionError, type ResearchRecord } from './types.js';

export type ContentPart = { markdown: string; evidence: string[] };

/** Keep tables and fenced blocks intact. Unsupported structures fail before queuing. */
export function prepareContent(record: ResearchRecord, maxChars = 12_000): ContentPart[] {
  const sections = [
    ...record.messages.map((m, i) => `## 用户问题 ${i + 1}\n\n${m.text}`),
    `## 完整回答\n\n${record.answer}`,
    ...(record.sources.length ? [`## 来源\n\n${record.sources.map((s) => `- ${s}`).join('\n')}`] : []),
  ];
  const parts: ContentPart[] = [];
  for (const section of sections) {
    const lines = section.replace(/\r\n/g, '\n').split('\n');
    let block: string[] = [];
    let fence: string | undefined;
    const flush = () => {
      if (!block.length) return;
      const markdown = block.join('\n');
      const chunks = splitTable(markdown, maxChars);
      for (const chunk of chunks) parts.push({ markdown: chunk, evidence: evidenceFor(chunk) });
      block = [];
    };
    for (const line of lines) {
      const match = line.match(/^\s*(`{3,}|~{3,})/);
      if (match) {
        if (!fence) fence = match[1];
        else if (match[1]![0] === fence[0] && match[1]!.length >= fence.length) fence = undefined;
      }
      if (!fence && !line.trim()) { flush(); continue; }
      block.push(line);
    }
    if (fence) throw new NotionError('unclosed_code_fence');
    flush();
  }
  for (const part of parts) validateTables(part.markdown);
  return parts;
}

function splitTable(markdown: string, maxChars: number): string[] {
  if (markdown.length <= maxChars) return [markdown];
  validateTables(markdown);
  const lines = markdown.split('\n');
  if (!lines.every((l) => /^\s*\|/.test(l)) || !/^\s*\|[\s:|\-]+\|\s*$/.test(lines[1] ?? '')) {
    throw new NotionError('content_structure_too_large');
  }
  const header = lines.slice(0, 2).join('\n');
  const chunks: string[] = [];
  let current = header;
  for (const row of lines.slice(2)) {
    if (header.length + row.length + 1 > maxChars) throw new NotionError('table_row_too_large');
    if (current.length + row.length + 1 > maxChars) { chunks.push(current); current = header; }
    current += `\n${row}`;
  }
  if (current !== header) chunks.push(current);
  return chunks;
}

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
}

function validateTables(markdown: string): void {
  const lines = markdown.split('\n');
  let code = false;
  let columns: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(`{3,}|~{3,})/.test(line)) code = !code;
    if (code) continue;
    if (/^\s*\|/.test(line)) {
      const row = cells(line);
      columns ??= row.length;
      if (row.length !== columns) throw new NotionError('table_column_mismatch');
      if (row.some((c) => c.length > 4000)) throw new NotionError('table_cell_too_large');
    } else columns = undefined;
    // Plain HTML has incompatible rendering semantics; retain the source upstream.
    if (/<\/?(?:table|tr|td|div|details|iframe|script)\b/i.test(line)) {
      throw new NotionError('unsupported_content_format');
    }
  }
}

/** Readback may change Markdown delimiters, but every text/link/numeric token must remain. */
export function evidenceFor(markdown: string): string[] {
  return markdown.split('\n').filter((l) => !/^\s*\|?(?:\s*:?-+:?\s*\|?)+\s*$/.test(l))
    .flatMap((line) => line.split(/(?<!\\)\|/))
    .map(canonicalText).filter(Boolean);
}

export function canonicalText(text: string): string {
  return text.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\\([|*_`])/g, '$1').replace(/[\s#*`~|\[\]()]/g, '');
}

export function verifyContent(page: { content: string; complete: boolean }, parts: ContentPart[]): void {
  if (!page.complete) throw new NotionError('read_incomplete');
  const text = canonicalText(page.content);
  let offset = 0;
  for (const part of parts) {
    for (const evidence of part.evidence) {
      const index = text.indexOf(evidence, offset);
      if (index < 0) throw new NotionError('content_verification_failed');
      offset = index + evidence.length;
    }
  }
}
