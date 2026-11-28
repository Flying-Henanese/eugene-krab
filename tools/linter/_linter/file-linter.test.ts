import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatches, extractModuleSpecifiers, FileContext } from './file-linter.js';
import { LintSeverity } from './types.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eugene-linter-core-'));
  tempDirs.push(dir);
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

describe('FileContext', () => {
  test('parses lint-disable-next-line, lint-disable-line, and eslint alias suppressions', () => {
    const content = [
      '// lint-disable-next-line IMPORT_BOUNDARY(no-cli-in-gateway): test',
      "import { x } from '../cli.js';",
      'const a: any = 1; // lint-disable-line CODING_INVARIANTS',
      '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
      'const b: any = 2;',
      'const c: any = 3;',
    ].join('\n');

    const ctx = new FileContext('/repo', 'src/example.ts', content);
    expect(ctx.isSuppressed(2, 'IMPORT_BOUNDARY', 'no-cli-in-gateway')).toBe(true);
    expect(ctx.isSuppressed(2, 'IMPORT_BOUNDARY', 'other-rule')).toBe(false);
    expect(ctx.isSuppressed(3, 'CODING_INVARIANTS', 'no-explicit-any')).toBe(true);
    expect(ctx.isSuppressed(5, 'CODING_INVARIANTS', 'no-explicit-any')).toBe(true);
    expect(ctx.isSuppressed(6, 'CODING_INVARIANTS', 'no-explicit-any')).toBe(false);
  });

  test('extracts static imports, re-exports, dynamic imports, and require calls', () => {
    const content = [
      "import type { Foo } from './foo.js';",
      "export { bar } from './bar.js';",
      "const dyn = () => import('../baz.js');",
      "const cjs = require('node:fs');",
    ].join('\n');

    const ctx = new FileContext('/repo', 'src/example.ts', content);
    const hits = extractModuleSpecifiers(ctx);

    expect(hits.map((h) => ({ specifier: h.specifier, kind: h.kind, isTypeOnly: h.isTypeOnly }))).toEqual([
      { specifier: './foo.js', kind: 'import', isTypeOnly: true },
      { specifier: './bar.js', kind: 'export', isTypeOnly: false },
      { specifier: '../baz.js', kind: 'dynamic-import', isTypeOnly: false },
      { specifier: 'node:fs', kind: 'require', isTypeOnly: false },
    ]);
  });
});

describe('applyPatches', () => {
  test('applies line/column patches cleanly and preserves line endings', () => {
    const dir = createTempDir();
    const filePath = join(dir, 'sample.ts');
    writeFileSync(
      filePath,
      "import { a } from './alpha';\nimport { b } from './beta.ts';\n",
      'utf8',
    );

    const summary = applyPatches(dir, [
      {
        path: 'sample.ts',
        line: 1,
        char: 19,
        code: 'CODING_INVARIANTS',
        severity: LintSeverity.ERROR,
        name: 'esm-relative-import-js-extension',
        description: 'fix alpha',
        original: "'./alpha'",
        replacement: "'./alpha.js'",
      },
      {
        path: 'sample.ts',
        line: 2,
        char: 19,
        code: 'CODING_INVARIANTS',
        severity: LintSeverity.ERROR,
        name: 'esm-relative-import-js-extension',
        description: 'fix beta',
        original: "'./beta.ts'",
        replacement: "'./beta.js'",
      },
    ]);

    expect(summary).toEqual({
      applied: 2,
      skipped: 0,
      touchedFiles: ['sample.ts'],
    });
    expect(readFileSync(filePath, 'utf8')).toBe(
      "import { a } from './alpha.js';\nimport { b } from './beta.js';\n",
    );
  });
});
