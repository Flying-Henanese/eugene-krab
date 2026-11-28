import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { formatResult, parseCliArgs, runLinters } from './runner.js';

const tempDirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'eugene-linter-runner-'));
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

describe('linter runner', () => {
  test('parses CLI flags including --take, --skip, --format, -a, and positional paths', () => {
    const parsed = parseCliArgs([
      '--take',
      'IMPORT_BOUNDARY,CODING_INVARIANTS',
      '--skip=HARNESS_DOCS',
      '--format=ndjson',
      '-a',
      'src/gateway',
    ]);
    expect(parsed).toEqual({
      help: false,
      list: false,
      applyPatches: true,
      format: 'ndjson',
      take: ['IMPORT_BOUNDARY', 'CODING_INVARIANTS'],
      skip: ['HARNESS_DOCS'],
      targets: ['src/gateway'],
    });
  });

  test('throws on unknown --take linter code', async () => {
    const root = makeRepo({});
    await expect(runLinters({ repoRoot: root, take: ['DOES_NOT_EXIST'] })).rejects.toThrow(
      'Unknown linter code',
    );
  });

  test('runs selected adapters, emits NDJSON, and applies auto-fix patches with applyPatches', async () => {
    const root = makeRepo({
      'src/util.ts': 'export const ok = true;\n',
      'src/app.ts': "import { ok } from './util';\nexport const v = ok;\n",
    });

    const dryRun = await runLinters({
      repoRoot: root,
      take: ['CODING_INVARIANTS'],
    });
    expect(dryRun.errorCount).toBe(1);
    const ndjson = formatResult(dryRun, 'ndjson');
    const parsedLine = JSON.parse(ndjson) as { code: string; name: string; replacement: string };
    expect(parsedLine.code).toBe('CODING_INVARIANTS');
    expect(parsedLine.name).toBe('esm-relative-import-js-extension');
    expect(parsedLine.replacement).toBe("'./util.js'");

    const fixedRun = await runLinters({
      repoRoot: root,
      take: ['CODING_INVARIANTS'],
      applyPatches: true,
    });
    expect(fixedRun.patches.applied).toBe(1);
    expect(readFileSync(join(root, 'src/app.ts'), 'utf8')).toBe(
      "import { ok } from './util.js';\nexport const v = ok;\n",
    );

    const afterFix = await runLinters({
      repoRoot: root,
      take: ['CODING_INVARIANTS'],
    });
    expect(afterFix.errorCount).toBe(0);
  });
});
