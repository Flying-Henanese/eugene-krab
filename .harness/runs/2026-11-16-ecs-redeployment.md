# ECS redeployment of 98ac6da

User authorized synchronizing current code to Alibaba Cloud and redeploying.

## Verification

- Source: `98ac6da845ac054d73c77b79fefabe8a5183d21a`; local tree was clean and
  GitHub `origin/main` matched this commit.
- Exported the committed tree using `git archive` into a temporary directory,
  excluding private `.env` and `.dexter` data, and linked existing dependencies.
- Bun version: `1.3.14` locally and in the deployed container.
- `bun run typecheck`: passed.
- `bun test --isolate`: 585 passed, 0 failed, 1425 assertions across 79 files.
- Test output: `/private/tmp/eugene-deploy-verify.ePrF3z/verification-tests.log`
  (temporary local artifact; not a durable repository dependency).

## Deployment

- Target: ECS `i-uf6isgy1aeg3ut4txhzc`, `cn-shanghai`, `/home/eugene-krab`.
- Remote tree was clean at `371d706` before deployment.
- Fast-forwarded `origin/main` and verified the full target commit above.
- `docker compose config -q`: passed.
- Recreated `dexter-gateway` using
  `docker compose up -d --no-build --force-recreate dexter-gateway`.
- Reused the existing image: package manifest, lockfile, Dockerfile and Compose
  configuration are unchanged between the previous and target commits; Compose
  bind-mounts the updated source into `/app/src`.
- Preserved host `.env` and `.dexter` configuration and runtime state.
- Container started at 2026-11-16 09:33:45 Asia/Shanghai. Post-start checks found
  it running, not restarting, with restart count 0 and a clean remote checkout.
- Startup logs reported `Dexter gateway running` and Feishu `ws client ready`.
  Bun also emitted warnings for unimplemented WebSocket `upgrade` and
  `unexpected-response` events; no startup failure was observed.

No live model query or end-to-end Feishu message exchange was performed.
No new commit, push, tag or release was created by this deployment.
