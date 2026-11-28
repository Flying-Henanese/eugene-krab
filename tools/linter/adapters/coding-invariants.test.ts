import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LinterDefinition } from '../_linter/types.js';
import { CodingInvariantsLinter } from './coding-invariants.js';

const tempDirs: string[] = [];

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'eugene-coding-invariants-'));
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

describe('CodingInvariantsLinter', () => {
  const linter = new CodingInvariantsLinter();

  const makeDef = (options?: Record<string, unknown>): LinterDefinition => ({
    code: 'CODING_INVARIANTS',
    description: 'test',
    adapter: 'coding-invariants',
    includePatterns: ['src/**/*.ts'],
    options,
  });

  test('detects missing .js extensions on relative imports and generates exact patch', () => {
    const root = makeFixture({
      'src/sub/index.ts': 'export const ok = 1;\n',
      'src/helper.ts': 'export const h = 1;\n',
      'src/main.ts': [
        "import { h } from './helper';",
        "import { ok } from './sub';",
        "import { h2 } from './helper.ts';",
        "import data from './meta.json';",
        "import { good } from './helper.js';",
      ].join('\n'),
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: makeDef(),
      files: ['src/main.ts'],
    });

    expect(msgs.map((m) => ({ name: m.name, original: m.original, replacement: m.replacement }))).toEqual([
      { name: 'esm-relative-import-js-extension', original: "'./helper'", replacement: "'./helper.js'" },
      { name: 'esm-relative-import-js-extension', original: "'./sub'", replacement: "'./sub/index.js'" },
      { name: 'esm-relative-import-js-extension', original: "'./helper.ts'", replacement: "'./helper.js'" },
    ]);
  });

  test('detects CommonJS require() and module.exports/exports assignments', () => {
    const root = makeFixture({
      'src/legacy.ts': [
        "const fs = require('node:fs');",
        'module.exports = { fs };',
        'exports.foo = 1;',
      ].join('\n'),
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: makeDef(),
      files: ['src/legacy.ts'],
    });
    expect(msgs.map((m) => m.name)).toEqual(['no-commonjs', 'no-commonjs', 'no-commonjs']);
  });

  test('flags explicit any unless suppressed or allowlisted, ignoring comments and strings', () => {
    const root = makeFixture({
      'src/clean.ts': [
        '// any in a comment should not trigger',
        'const text = "value: any";',
        'export const typed: unknown = text;',
      ].join('\n'),
      'src/bad.ts': [
        'export const bad: any = 1;',
        '// lint-disable-next-line CODING_INVARIANTS(no-explicit-any): justified',
        'export const suppressed: any = 2;',
      ].join('\n'),
      'src/legacy-allowed.ts': 'export const legacy: any = 3;\n',
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: makeDef({ explicitAnyExcludePatterns: ['src/legacy-allowed.ts'] }),
      files: ['src/clean.ts', 'src/bad.ts', 'src/legacy-allowed.ts'],
    });

    expect(msgs.map((m) => `${m.path}:${m.line}:${m.name}`)).toEqual([
      'src/bad.ts:1:no-explicit-any',
    ]);
  });
});
