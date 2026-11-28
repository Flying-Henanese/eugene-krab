# Repository TypeScript Linter

Lightweight repository linter modeled on PyTorch's `tools/linter/` (`lintrunner` + `adapters/` + `_linter/`):

- `_linter/types.ts`: standardized `LintMessage` & `LintSeverity` diagnostic protocol (`path`, `line`, `char`, `code`, `severity`, `name`, `description`, `original`, `replacement`).
- `_linter/file-linter.ts`: `FileLinter` base class, lazy TypeScript AST access, inline `// lint-disable-next-line CODE(rule)` suppression, and safe `--apply-patches` patching.
- `config.ts`: declarative linter registry (equivalent to `.lintrunner.toml`).
- `adapters/`: self-contained rule adapters (`import-boundary`, `coding-invariants`, `harness-docs`, `loop-state-schema`).
- `runner.ts`: CLI orchestrator supporting `--take`, `--skip`, `--format pretty|json|ndjson`, `--apply-patches`, `--list`, and positional paths.

## Commands

```sh
bun run lint
bun run lint -- --list
bun run lint -- --take IMPORT_BOUNDARY,CODING_INVARIANTS
bun run lint -- --format ndjson
bun run lint:fix
```

## Adding A New Adapter

1. Create `tools/linter/adapters/<name>.ts` extending `FileLinter` (or implementing `LinterAdapter`), emitting remediation-guided `LintMessage` entries.
2. Register the adapter in `tools/linter/adapters/index.ts`.
3. Add a declarative entry in `tools/linter/config.ts` with `code`, `includePatterns`, and optional `excludePatterns`/`options`.
4. Add unit tests alongside the adapter (`tools/linter/adapters/<name>.test.ts`).
