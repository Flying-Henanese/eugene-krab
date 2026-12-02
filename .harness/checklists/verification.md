# Verification Checklist

Use this before claiming a change is done.

## Minimum For Docs-Only Harness Changes

- `bun run lint -- --take HARNESS_DOCS,LOOP_STATE_SCHEMA` (or `bun run lint`)
- `git diff --check`
- A targeted grep/readback that verifies `AGENTS.md` points to `.harness/README.md`.
- A targeted grep/readback that verifies `.harness/README.md` routes key task types to context files.
- Check local file references and links in every changed document, including
  references to moved or deleted files beyond the entrypoints. Resolve paths
  from their documented base; check glob matches where applicable. Clearly
  distinguish runtime-generated paths and placeholders, which need not exist
  in the checkout.
- Read back changed instructions for consistency with related harness rules,
  and verify descriptions of current behavior against the relevant source.

Bun tests and type checking are not required when only documentation changes.

## Minimum For TypeScript Logic Changes

- Focused `bun test` files for the touched module.
- `bun run typecheck`
- `bun run lint`
- `git diff --check`

## Gateway Changes

Prefer focused tests first:

- `bun test src/gateway/config.test.ts`
- `bun test src/gateway/routing/resolve-route.test.ts`
- `bun test src/gateway/channels/feishu/*.test.ts`
- `bun test src/gateway/channels/whatsapp/*.test.ts`

Then run broader `bun test` when the blast radius is not obvious.

## Notion Archive And Personal Binding Changes

Run focused checks locally before full verification:

- `bun test src/integrations/notion`
- `bun test src/gateway/gateway.feishu.test.ts src/gateway/channels/feishu`
- `bun run typecheck`

Cover single-use/expired pairing, exact caller isolation, callback versus first
confirmation, pause/disconnect, restart persistence, existing-database selection,
field/ancestry/relation validation and recovery without duplicate remote writes.
For workspace reads, cover exact-caller tool visibility, navigation page
renames, invalid source/relations, cancellation and incomplete results.
Regression checks for restricted rows should exercise fetch-only overview,
paginated unfiltered saved views and preservation of the evidence filter.
For research capture, check consumption order and stable inbound IDs, separate
late replies, failed-turn handling, restart recovery, caller-bound write intent,
and save → sync status → history → live readback with personal review.

Use the designated test root for live checks and follow the
[personal setup workflow](../workflows/notion-personal-setup.md). Record server
readback and successful natural-language Feishu acceptance separately. The
Feishu check should show the three pages and their links, list both a linked
dynamic and an unrelated timeline item for the same stock, then return only
the linked evidence in the review query along with the baseline and deadline.
Choose a date window that includes the fixture's dynamics. Browser callbacks,
container wiring and real token rotation require their own evidence.

On the current small ECS, use memory/CPU-limited isolated Notion tests and
bounded readback instead of unrestricted full compilation/tests. Run full checks
locally. In the observed local environment, existing controller summary tests
can read real `OPENAI_API_KEY` from `.env` and call the model; the verified offline
full-suite invocation was `OPENAI_API_KEY='' bun test --isolate`. This changes
only that process environment, not the private file or production configuration.
Record the command and limits actually used; do not repeat old test counts as
new verification evidence.

## Finance Tool Changes

Cover:

- provider selection and env-gated registration
- malformed or unsupported ticker inputs
- permission-denied partial-data behavior where applicable
- prompt-visible descriptions

## Test Design And Final Review

- Keep `*.test.ts` files close to the behavior they cover. Prefer deterministic
  unit tests for parser, config, and routing logic; mock or isolate upstream
  finance, search, and channel APIs when live access is unavailable.
- Review the final diff for regressions, stale tool descriptions, channel code
  in shared gateway modules, CLI-only assumptions in headless paths, missing
  `env.example` updates, credential exposure, missing focused tests, and harness
  context that no longer matches source.
- Lead review feedback with concrete findings and file paths.

## Report Honestly

If network, credentials, Feishu app access, or upstream finance permissions prevent full verification, state that clearly and report the static/unit checks that did run.
