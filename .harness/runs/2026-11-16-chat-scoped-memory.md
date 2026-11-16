# Feishu chat-scoped memory verification

Date: 2026-11-16. Local implementation complete; no deployment or live Feishu
acceptance performed.

## Scope and behavior

See [the implementation plan](../plans/2026-11-16-chat-scoped-memory-phase1-plan.md)
and [current gateway context](../context/gateway-and-channels.md).

- Feishu private chats receive separate long-term/daily files and indexes.
  Context injection, memory tools, and compaction flush share the run's manager.
- Late queued follow-ups preserve the original trusted chat route. Restarted
  managers recover their own files. Legacy memory/history is left untouched and
  excluded from scoped context and indexing.
- Scheduled and unidentified gateway runs cannot obtain private memory tools,
  including through allow-lists or delegated workers. File tools protect runtime
  state; current-run spilled-result reads remain available under exact grants.
- Shared browser/global heartbeat tools are excluded from gateway runs because
  they provide alternate runtime access. CLI receives no new memory scope.

## Evidence

- Focused tests cover memory-tool A/B write/search/edit/reopen, daily files,
  context loading, late queued follow-ups, flush, scheduled/missing identity,
  global memory disable, delegated access, path traversal, symlinks, Unicode
  filename fallback, mixed-case runtime paths, and per-run result files.
- `bun run typecheck`: passed.
- `env OPENAI_API_KEY= bun --no-env-file test`: **596 passed, 0 failed**, 84 files.
  The gateway integration case additionally runs five real-Agent scenarios in a
  fresh subprocess, isolating it from existing controller `mock.module(Agent)`
  mocks that persist across test files.
- An unmodified `bun test` in this developer checkout reached 582 passes and 17
  CLI-controller timeouts. `src/utils/env.ts` explicitly loads `.env` even with
  Bun's `--no-env-file`; existing controller tests let answer summarization call
  the external model. Setting an empty `OPENAI_API_KEY` prevents dotenv from
  restoring that credential and makes these tests deterministic/offline. A
  single failing controller case passed with this override; the original source
  snapshot without private environment files also passed its controller tests.
  No credentials or private runtime files were copied to the snapshot.
- `git diff --check` and `git diff --cached --check`: passed.
- Independent Standards and Spec reviews each found one path bypass (Unicode
  fallback and mixed-case runtime directory spelling). Both were fixed with
  regressions; both re-reviews reported no remaining actionable findings.

Real Feishu execution, production restart, and rollout remain unverified.
