import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { LintSeverity, type LinterDefinition } from '../_linter/types.js';
import { LoopStateSchemaLinter } from './loop-state-schema.js';

const tempDirs: string[] = [];

const MINIMAL_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['taskId', 'status', 'tags', 'updatedAt'],
  properties: {
    taskId: { type: 'string', minLength: 1 },
    status: { enum: ['running', 'complete'] },
    tags: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } },
    updatedAt: { type: 'string', format: 'date-time' },
  },
};

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'eugene-loop-schema-'));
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

describe('LoopStateSchemaLinter', () => {
  const linter = new LoopStateSchemaLinter();

  const makeDef = (stateSeverity: 'error' | 'warning' = 'error'): LinterDefinition => ({
    code: 'LOOP_STATE_SCHEMA',
    description: 'test',
    adapter: 'loop-state-schema',
    includePatterns: ['.harness/loops/state.schema.json', '.harness/loops/.state/*.json'],
    runWhenEmpty: true,
    options: {
      schemaPath: '.harness/loops/state.schema.json',
      stateSeverity,
    },
  });

  test('passes when schema and state files conform', () => {
    const root = makeFixture({
      '.harness/loops/state.schema.json': JSON.stringify(MINIMAL_SCHEMA),
      '.harness/loops/.state/ok.json': JSON.stringify({
        taskId: 'demo',
        status: 'complete',
        tags: ['a', 'b'],
        updatedAt: '2026-11-27T08:00:00Z',
      }),
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: makeDef(),
      files: ['.harness/loops/state.schema.json', '.harness/loops/.state/ok.json'],
    });
    expect(msgs).toEqual([]);
  });

  test('reports schema violations with configured severity', () => {
    const root = makeFixture({
      '.harness/loops/state.schema.json': JSON.stringify(MINIMAL_SCHEMA),
      '.harness/loops/.state/bad.json': JSON.stringify({
        taskId: '',
        status: 'unknown',
        tags: ['dup', 'dup'],
        updatedAt: 'not-a-date',
        extraField: true,
      }),
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: makeDef('warning'),
      files: ['.harness/loops/state.schema.json', '.harness/loops/.state/bad.json'],
    });
    expect(msgs.length).toBeGreaterThanOrEqual(4);
    expect(msgs.every((m) => m.severity === LintSeverity.WARNING)).toBe(true);
    expect(msgs.every((m) => m.name === 'loop-state-schema-violation')).toBe(true);
  });

  test('reports missing schema as error', () => {
    const root = makeFixture({});
    const msgs = linter.lint({
      repoRoot: root,
      definition: makeDef('warning'),
      files: [],
    });
    expect(msgs.map((m) => `${m.severity}:${m.name}`)).toEqual(['error:loop-schema-missing']);
  });
});
