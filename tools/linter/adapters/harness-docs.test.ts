import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { LintSeverity, type LinterDefinition } from '../_linter/types.js';
import { extractHeadingSlugs, HarnessDocsLinter, slugifyHeading } from './harness-docs.js';

const tempDirs: string[] = [];

const DEF: LinterDefinition = {
  code: 'HARNESS_DOCS',
  description: 'test',
  adapter: 'harness-docs',
  includePatterns: ['AGENTS.md', '.harness/**/*.md'],
  runWhenEmpty: true,
  options: {
    maxAgentsLines: 10,
    maxHarnessReadmeLines: 20,
    maxContextLines: 5,
    requiredHarnessRoutes: ['context/', 'workflows/', 'standards/', 'checklists/'],
  },
};

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'eugene-harness-docs-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('HarnessDocsLinter', () => {
  const linter = new HarnessDocsLinter();

  test('slugifies ASCII, Unicode, and duplicate headings', () => {
    expect(slugifyHeading('Notion Workspace Query Fails Or Returns Partial Data')).toBe(
      'notion-workspace-query-fails-or-returns-partial-data',
    );
    const slugs = extractHeadingSlugs('# Intro\n## 概览\n## Intro\n```\n# Ignored\n```');
    expect(slugs.has('intro')).toBe(true);
    expect(slugs.has('intro-1')).toBe(true);
    expect(slugs.has('概览')).toBe(true);
    expect(slugs.has('ignored')).toBe(false);
  });

  test('passes a valid harness layout and ignores code-fenced or external links', () => {
    const root = makeFixture({
      'AGENTS.md': '# Guide\nRead `.harness/README.md`.\n',
      '.harness/README.md': [
        '# Harness',
        '- `context/`',
        '- `workflows/`',
        '- `standards/`',
        '- `checklists/`',
        '- [Guide](context/overview.md#core-boundary)',
        '```md',
        '[Ignored](does-not-exist.md)',
        '```',
        'Inline `[also-ignored](missing.md)` and [ext](https://example.com).',
      ].join('\n'),
      '.harness/context/overview.md': '# Overview\n## Core Boundary\nOK.\n',
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: DEF,
      files: ['AGENTS.md', '.harness/README.md', '.harness/context/overview.md'],
    });
    expect(msgs).toEqual([]);
  });

  test('flags broken local links, broken anchors, entrypoint bloat, and emits context size advice', () => {
    const root = makeFixture({
      'AGENTS.md': Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n'),
      '.harness/README.md': [
        '# Harness',
        '- `context/`',
        '- [Broken File](context/missing.md)',
        '- [Broken Anchor](context/long.md#missing-section)',
      ].join('\n'),
      '.harness/context/long.md': '# Long\n1\n2\n3\n4\n5\n6\n',
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: DEF,
      files: ['AGENTS.md', '.harness/README.md', '.harness/context/long.md'],
    });

    const names = msgs.map((m) => `${m.severity}:${m.name}`);
    expect(names).toContain(`${LintSeverity.ERROR}:agents-entrypoint-too-long`);
    expect(names).toContain(`${LintSeverity.ERROR}:agents-missing-harness-route`);
    expect(names).toContain(`${LintSeverity.ERROR}:harness-readme-missing-route`);
    expect(names).toContain(`${LintSeverity.ERROR}:broken-local-link`);
    expect(names).toContain(`${LintSeverity.ERROR}:broken-heading-anchor`);
    expect(names).toContain(`${LintSeverity.ADVICE}:context-file-size-advice`);
  });
});
