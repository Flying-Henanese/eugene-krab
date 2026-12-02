import { expect, test } from 'bun:test';
import { prepareContent, verifyContent } from './content.js';
import { originalHash, type ResearchRecord } from './types.js';

function sample(answer: string): ResearchRecord {
  const messages = [{ id: 'q', text: '合成测试问题' }];
  return { schemaVersion: 1, id: 'sample', owner: 'synthetic-owner', sourceChat: 'sample-chat', status: 'completed',
    researchedAt: '2026-11-17T00:00:00+08:00', title: '合成测试', kind: 'test', securities: [], sources: [],
    messages, answer, originalHash: originalHash({ messages, answer }) };
}

test('long Chinese tables are split at row boundaries with repeated headers and every value preserved', () => {
  const answer = '| 指标 | 金额 |\n| --- | --- |\n' + Array.from({ length: 250 }, (_, i) => `| 中文指标 ${i + 1} | ${i + 1}.25 亿元 |`).join('\n');
  const parts = prepareContent(sample(answer), 2000);
  expect(parts.every((p) => p.markdown.length <= 2000)).toBe(true);
  expect(parts.filter((p) => p.markdown.includes('| 指标 | 金额 |')).length).toBeGreaterThan(2);
  expect(parts.map((p) => p.markdown).join('\n')).toContain('250.25 亿元');
  verifyContent({ content: parts.map((p) => p.markdown).join('\n'), complete: true }, parts);
});

test('formatting failures and truncated readback cannot become saved success', () => {
  expect(() => prepareContent(sample('| A | B |\n| --- | --- |\n| 1 |'))).toThrow('table_column_mismatch');
  const parts = prepareContent(sample('收益 -12.25 万元，30.5%。\n\n[证据](https://example.com/source)'));
  expect(() => verifyContent({ content: '收益 12.25 万元，30.5%。', complete: true }, parts)).toThrow('content_verification_failed');
  expect(() => verifyContent({ content: '收益 -12.25 万元，30.5%。', complete: false }, parts)).toThrow('read_incomplete');
});
