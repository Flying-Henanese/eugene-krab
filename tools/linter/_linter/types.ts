/**
 * Core data structures modeled on PyTorch's `tools/linter/adapters/_linter`
 * and `lintrunner` diagnostic protocol.
 */

export const LintSeverity = {
  ERROR: 'error',
  WARNING: 'warning',
  ADVICE: 'advice',
  DISABLED: 'disabled',
} as const;

export type LintSeverity = (typeof LintSeverity)[keyof typeof LintSeverity];

/**
 * Standardized diagnostic emitted by every linter adapter.
 *
 * Mirrors PyTorch's `LintMessage` dataclass so diagnostics can be rendered
 * cleanly for humans/agents, streamed as NDJSON, or auto-patched.
 */
export interface LintMessage {
  /** Repo-relative POSIX path, or null for repository-wide diagnostics. */
  path: string | null;
  /** 1-indexed line number, or null for whole-file / repo-level diagnostics. */
  line: number | null;
  /** 1-indexed column offset, or null when column precision is unavailable. */
  char: number | null;
  /** Short linter identifier matching LinterDefinition.code (e.g. "IMPORT_BOUNDARY"). */
  code: string;
  /** Blocking severity: `error` fails CI; `warning`/`advice` are non-blocking. */
  severity: LintSeverity;
  /** Stable rule identifier within the linter (e.g. "no-cli-in-gateway"). */
  name: string;
  /** Detailed explanation plus actionable remediation instructions. */
  description: string;
  /** Original substring for optional auto-fix (`--apply-patches`). */
  original?: string | null;
  /** Replacement substring for optional auto-fix (`--apply-patches`). */
  replacement?: string | null;
}

export interface LinterDefinition {
  /** Unique uppercase linter code (equivalent to `code` in `.lintrunner.toml`). */
  code: string;
  /** Human-readable summary shown in `--list`. */
  description: string;
  /** Adapter key in `ADAPTER_REGISTRY`. */
  adapter: string;
  /** Repo-relative glob patterns selecting files for this linter. */
  includePatterns: readonly string[];
  /** Repo-relative glob patterns excluded from this linter. */
  excludePatterns?: readonly string[];
  /**
   * When true, the adapter still executes with an empty `files` array
   * (useful for repo-level checks or gitignored local-state validators).
   */
  runWhenEmpty?: boolean;
  /** Adapter-specific typed configuration object. */
  options?: Record<string, unknown>;
}

export interface AdapterRunContext {
  /** Absolute path to repository root. */
  repoRoot: string;
  /** Active linter definition from `config.ts`. */
  definition: LinterDefinition;
  /** Sorted, repo-relative POSIX file paths matched for this adapter. */
  files: readonly string[];
}

export interface LinterAdapter {
  readonly id: string;
  lint(context: AdapterRunContext): Promise<LintMessage[]> | LintMessage[];
}

export type OutputFormat = 'pretty' | 'json' | 'ndjson';

export interface RunnerOptions {
  repoRoot: string;
  /** Optional explicit file or directory targets relative to repoRoot (or absolute). */
  targets?: readonly string[];
  /** Only run linters whose `code` is in this set. */
  take?: readonly string[];
  /** Skip linters whose `code` is in this set. */
  skip?: readonly string[];
  /** Apply unambiguous `original` -> `replacement` patches to disk. */
  applyPatches?: boolean;
  /** Override linter definitions (primarily for tests). */
  definitions?: readonly LinterDefinition[];
  /** Override adapter registry (primarily for tests). */
  adapters?: ReadonlyMap<string, LinterAdapter>;
}

export interface PatchSummary {
  applied: number;
  skipped: number;
  touchedFiles: string[];
}

export interface RunResult {
  messages: LintMessage[];
  errorCount: number;
  warningCount: number;
  adviceCount: number;
  executedLinters: string[];
  patches: PatchSummary;
}
