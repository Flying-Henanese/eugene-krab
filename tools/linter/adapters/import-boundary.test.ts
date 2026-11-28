import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LinterDefinition } from '../_linter/types.js';
import { ImportBoundaryLinter } from './import-boundary.js';

const tempDirs: string[] = [];

const DEF: LinterDefinition = {
  code: 'IMPORT_BOUNDARY',
  description: 'test',
  adapter: 'import-boundary',
  includePatterns: ['src/**/*.ts'],
};

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'eugene-import-boundary-'));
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

describe('ImportBoundaryLinter', () => {
  const linter = new ImportBoundaryLinter();

  test('flags CLI imports inside gateway modules', () => {
    const root = makeFixture({
      'src/gateway/agent-runner.ts': [
        "import { tui } from '@mariozechner/pi-tui';",
        "import { start } from '../cli.js';",
        "import { panel } from '@/components/debug-panel.js';",
      ].join('\n'),
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: DEF,
      files: ['src/gateway/agent-runner.ts'],
    });
    expect(msgs.map((m) => m.name)).toEqual([
      'no-cli-in-gateway',
      'no-cli-in-gateway',
      'no-cli-in-gateway',
    ]);
    expect(msgs[0]?.description).toContain('Remediation:');
  });

  test('flags bash tool imports in gateway and subagent modules', () => {
    const root = makeFixture({
      'src/gateway/utils.ts': "import { run } from '../tools/bash/shell-runner.js';\n",
      'src/tools/subagent/spawn.ts': "import { tool } from '../bash/bash-tool.js';\n",
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: DEF,
      files: ['src/gateway/utils.ts', 'src/tools/subagent/spawn.ts'],
    });
    expect(msgs.map((m) => m.name)).toEqual([
      'no-bash-in-gateway-or-subagent',
      'no-bash-in-gateway-or-subagent',
    ]);
  });

  test('enforces channel isolation and shared-gateway boundaries while allowing composition roots', () => {
    const root = makeFixture({
      'src/gateway/channels/feishu/runtime.ts':
        "import { send } from '../whatsapp/outbound.js';\n",
      'src/gateway/routing/resolve-route.ts':
        "import { parse } from '../channels/feishu/runtime.js';\n",
      'src/gateway/gateway.ts':
        "import { createFeishuPlugin } from './channels/feishu/plugin.js';\n",
      'src/gateway/routing/ok.ts':
        "import type { Channel } from '../channels/types.js';\n",
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: DEF,
      files: [
        'src/gateway/channels/feishu/runtime.ts',
        'src/gateway/routing/resolve-route.ts',
        'src/gateway/gateway.ts',
        'src/gateway/routing/ok.ts',
      ],
    });
    expect(msgs.map((m) => `${m.path}:${m.name}`)).toEqual([
      'src/gateway/channels/feishu/runtime.ts:no-channel-cross-import',
      'src/gateway/routing/resolve-route.ts:gateway-shared-no-channel-internals',
    ]);
  });

  test('enforces finance provider isolation, pure calculator, and technical-analysis public boundary', () => {
    const root = makeFixture({
      'src/tools/finance/fundamentals.ts': "import { x } from './tushare/client.js';\n",
      'src/tools/finance/tushare/a-share.ts': "import { callApi } from '../api.js';\n",
      'src/tools/finance/financial-calculator.ts': "import axios from 'axios';\n",
      'src/tools/registry.ts': [
        "import { runTechnicalAnalysis } from './finance/technical-analysis/index.js';",
        "import { evalApp } from './finance/technical-analysis/applicability.js';",
      ].join('\n'),
      'src/tools/registry-ok.ts':
        "import { createTechnicalAnalysis } from './finance/technical-analysis/index.js';\n",
    });

    const msgs = linter.lint({
      repoRoot: root,
      definition: DEF,
      files: [
        'src/tools/finance/fundamentals.ts',
        'src/tools/finance/tushare/a-share.ts',
        'src/tools/finance/financial-calculator.ts',
        'src/tools/registry.ts',
        'src/tools/registry-ok.ts',
      ],
    });

    expect(msgs.map((m) => `${m.path}:${m.name}`)).toEqual([
      'src/tools/finance/fundamentals.ts:finance-provider-isolation',
      'src/tools/finance/tushare/a-share.ts:finance-provider-isolation',
      'src/tools/finance/financial-calculator.ts:financial-calculator-pure',
      'src/tools/registry.ts:technical-analysis-public-boundary',
      'src/tools/registry.ts:technical-analysis-public-boundary',
    ]);
  });
});
