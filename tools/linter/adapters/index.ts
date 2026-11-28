import type { LinterAdapter } from '../_linter/types.js';
import { CodingInvariantsLinter } from './coding-invariants.js';
import { HarnessDocsLinter } from './harness-docs.js';
import { ImportBoundaryLinter } from './import-boundary.js';
import { LoopStateSchemaLinter } from './loop-state-schema.js';

const BUILTIN_ADAPTERS: readonly LinterAdapter[] = [
  new ImportBoundaryLinter(),
  new CodingInvariantsLinter(),
  new HarnessDocsLinter(),
  new LoopStateSchemaLinter(),
];

export const ADAPTER_REGISTRY: ReadonlyMap<string, LinterAdapter> = new Map(
  BUILTIN_ADAPTERS.map((adapter) => [adapter.id, adapter]),
);
