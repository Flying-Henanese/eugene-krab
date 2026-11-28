import type { LinterDefinition } from './_linter/types.js';

/**
 * Declarative linter registry modeled on PyTorch's `.lintrunner.toml`.
 *
 * Each entry binds a short `code` and glob scope (`includePatterns` /
 * `excludePatterns`) to an adapter in `tools/linter/adapters/`.
 */
export const LINTER_CONFIG: readonly LinterDefinition[] = [
  {
    code: 'IMPORT_BOUNDARY',
    description:
      'Enforce module boundaries (gateway/CLI isolation, channel isolation, finance provider isolation, technical-analysis public boundary, bash CLI-only).',
    adapter: 'import-boundary',
    includePatterns: ['src/**/*.ts', 'src/**/*.tsx'],
    excludePatterns: [],
  },
  {
    code: 'CODING_INVARIANTS',
    description:
      'Enforce TypeScript ESM coding invariants (.js relative extensions, no CommonJS require/module.exports, no new explicit any).',
    adapter: 'coding-invariants',
    includePatterns: ['src/**/*.ts', 'src/**/*.tsx', 'tools/linter/**/*.ts'],
    excludePatterns: [],
    options: {
      // Pre-existing legacy `any` usage tracked separately to avoid unrelated churn.
      explicitAnyExcludePatterns: ['src/cli.ts', 'src/tools/search/exa.ts'],
    },
  },
  {
    code: 'HARNESS_DOCS',
    description:
      'Verify AGENTS.md/.harness/README.md entrypoints, progressive-disclosure budgets, and local Markdown links/anchors.',
    adapter: 'harness-docs',
    includePatterns: ['AGENTS.md', '.harness/**/*.md'],
    excludePatterns: [],
    runWhenEmpty: true,
    options: {
      maxAgentsLines: 100,
      maxHarnessReadmeLines: 120,
      maxContextLines: 300,
      requiredHarnessRoutes: ['context/', 'workflows/', 'standards/', 'checklists/'],
    },
  },
  {
    code: 'LOOP_STATE_SCHEMA',
    description:
      'Validate .harness/loops/state.schema.json and any active .harness/loops/.state/*.json files.',
    adapter: 'loop-state-schema',
    includePatterns: ['.harness/loops/state.schema.json', '.harness/loops/.state/*.json'],
    excludePatterns: [],
    runWhenEmpty: true,
    options: {
      schemaPath: '.harness/loops/state.schema.json',
      // Local `.state/*.json` files are gitignored ephemeral records; warn instead of
      // blocking unrelated work, while `state.schema.json` itself always fails on error.
      stateSeverity: 'warning',
    },
  },
];
