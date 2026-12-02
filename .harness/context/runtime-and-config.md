# Runtime And Config

Read this before changing commands, environment variables, provider selection, gateway startup, or runtime state.

## Package Runtime

- Runtime/package manager: Bun.
- Install: `bun install`
- CLI: `bun run start`
- Dev watch: `bun run dev`
- Gateway: `bun run gateway`
- WhatsApp login/setup: `bun run gateway:login`
- Type-check: `bun run typecheck`
- Lint: `bun run lint` (auto-fix safe patches: `bun run lint:fix`)
- Tests: `bun test`

`package.json` also contains a `postinstall` hook that installs Playwright Chromium.

## Environment Variables

Common environment variables are documented in `env.example`. Key groups:

- LLM providers: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `MOONSHOT_API_KEY`, `DEEPSEEK_API_KEY`, `GLM_API_KEY`, `OLLAMA_BASE_URL`, `OLLAMA_CLOUD_API_KEY`. The GLM provider accepts `OPENAI_API_KEY` as a backwards-compatible fallback when `GLM_API_KEY` is absent.
- Gateway/headless model policy: `DEXTER_AGENT_MODEL`, `DEXTER_AGENT_MODEL_PROVIDER`
- Subagent policy: `SUBAGENT_MODEL`, `SUBAGENT_ANALYSIS_MODEL`
- DeepSeek reasoning: `DEEPSEEK_REASONING_EFFORT`, `DEEPSEEK_SUBAGENT_REASONING_EFFORT`, `DEEPSEEK_ANALYSIS_SUBAGENT_REASONING_EFFORT`
- GLM 5.3 reasoning: `GLM_REASONING_EFFORT`, `GLM_SUBAGENT_REASONING_EFFORT`, `GLM_ANALYSIS_SUBAGENT_REASONING_EFFORT`; supported values are `max`, `high`, and `low`.
- Finance/search: `FINANCIAL_DATASETS_API_KEY`, `TUSHARE_TOKEN`, `EXASEARCH_API_KEY`, `PERPLEXITY_API_KEY`, `TAVILY_API_KEY`, `LANGSEARCH_API_KEY`, `X_BEARER_TOKEN`
- Feishu: `FEISHU_APP_ID`, `FEISHU_APP_SECRET`
- Optional Notion archive/personal binding: `NOTION_ARCHIVE_KEY`, `NOTION_OAUTH_REDIRECT_URI`, `NOTION_OAUTH_LISTEN_PORT`, `NOTION_OAUTH_BIND_HOST`; see [Notion mechanisms](notion-archive.md) and [setup workflow](../workflows/notion-personal-setup.md).
- LangSmith: `LANGSMITH_API_KEY`, `LANGSMITH_ENDPOINT`, `LANGSMITH_PROJECT`, `LANGSMITH_TRACING`

Never commit `.env`, real credentials, `.dexter/credentials`, or private runtime data.

## Model Selection

Interactive CLI model selection is stored in `.dexter/settings.json`. Gateway/headless runs can override with `DEXTER_AGENT_MODEL` and `DEXTER_AGENT_MODEL_PROVIDER`, and gateway config can provide `gateway.model` and `gateway.modelProvider`.

The settings file is optional local state. When it is absent or unreadable, the CLI falls back to the built-in `openai` provider and `gpt-5.5` model. Gateway model resolution prefers explicit arguments, gateway JSON, and `DEXTER_AGENT_MODEL` / `DEXTER_AGENT_MODEL_PROVIDER` before falling back to settings and then the same built-in defaults. The runtime does not need to generate a settings file merely to start.

DeepSeek thinking mode is handled in `src/model/llm.ts` for `deepseek-v4-pro`,
`deepseek-flash`, and the older `deepseek-v4-flash` ID. Provider-specific
`thinking` and `reasoning_effort` fields are sent through LangChain's
`modelKwargs`; explicit effort takes precedence over the environment value.
GLM 5.3 Flash routes to the Zhipu AI OpenAI-compatible endpoint and retains
`reasoning_content` across tool-call turns.

This fork prioritizes mainland Chinese models for upstream model updates.
`src/utils/model.ts` includes Kimi K3 and DeepSeek V4.1 Flash alongside older
model choices and local GLM support. The Moonshot endpoint remains
`https://api.moonshot.cn/v1`. Provider fast-model defaults in `src/providers.ts`
are `kimi-k3`, `deepseek-flash`, and `glm-5.3-flash`; explicit subagent model
overrides still take precedence. Saved model IDs are not automatically migrated
to these newer models. Moonshot keeps its conservative provider-wide context
window because the registry still supports older Kimi models. GPT, Anthropic,
Google and xAI updates from this upstream batch are intentionally excluded,
along with the Anthropic/LangChain dependency bumps.

`SUBAGENT_ANALYSIS_MODEL` overrides only `analysis` workers. For DeepSeek, `DEEPSEEK_ANALYSIS_SUBAGENT_REASONING_EFFORT` overrides reasoning effort only for those workers, then falls back to `DEEPSEEK_SUBAGENT_REASONING_EFFORT` and the normal main-model setting. Other subagent types continue to use the general subagent reasoning policy.

## Gateway Config

Gateway config is loaded from `DEXTER_GATEWAY_CONFIG` or `.dexter/gateway.json`. On first startup with the default path, if `.dexter/gateway.json` is absent and root `gateway.example.json` exists, the validated example is copied to the local path before loading. The committed example mirrors this project's current local configuration by enabling Feishu and its processing card; omitted WhatsApp settings retain the schema default of enabled. If neither local config nor example exists, the in-code fallback enables WhatsApp and disables Feishu. Feishu account credentials come from `FEISHU_APP_ID` and `FEISHU_APP_SECRET`, not from the JSON config.

The gateway config file is gitignored local state. `loadGatewayConfig()` seeds it from the root example only when using the default path and never overwrites an existing file. Explicit override paths remain caller-managed. `gateway:login` may also write the local file when it needs to persist WhatsApp setup.

## Local State

The `.dexter/` directory stores settings, gateway config, memory, scratchpads, sessions, credentials, and tool results. It is gitignored local runtime state and must not be committed.

Bash permissions live in the optional `permissions` section of
`.dexter/settings.json`, handled by `src/permissions/rules.ts`. The `allow`,
`ask`, and `deny` arrays contain rules such as `Bash(git status)` (exact command),
`Bash(git status:*)` (word prefix), or `Bash` (tool-wide). The optional
`defaultBashDecision` accepts `allow`, `ask`, or `deny` and defaults to `ask`.
The CLI's permanent approval option adds an allow rule without replacing other
settings. This adds no environment variables or gateway configuration fields.

## ECS Deployment And Administration

Use locally configured Workbench CLI for ECS commands. Workbench credentials
stay on the operator's computer; do not add AccessKeys, STS tokens, SSH keys,
`.env` contents or `~/.workbench/config.json` to the repository. Alibaba Cloud
Client supplies the optional authorization tunnel; it is a separate role.

As last verified on 2026-12-02:

| Item | Active value |
| --- | --- |
| Instance / region | `i-uf6isgy1aeg3ut4txhzc` / `cn-shanghai` |
| Active checkout | `/home/eugene-krab` |
| Image | `dexter-gateway:local` |
| Compose project / container | `eugene-krab` / `dexter-gateway` |
| Compose auto-overlay | `.env` sets `COMPOSE_PROJECT_NAME=eugene-krab` and `COMPOSE_FILE=docker-compose.yml:docker-compose.notion.yml` |
| Private environment | Host `/home/eugene-krab/.env` |
| Private runtime mount | Host `/home/eugene-krab/.dexter` → container `/app/.dexter` |
| Callback | Host `127.0.0.1:17893` → container `17893`; container explicitly binds `0.0.0.0` |

The root checkout and `dexter-gateway:local` image run the committed `main`
branch with Notion personal binding, workspace queries, research archive, and
scoped Feishu memory. Verify the running image ID and git `HEAD`; details and
acceptance evidence are in
[the root migration record](../runs/2026-12-02-ecs-root-migration.md).

Read-only container health check:

```sh
workbench exec \
  --instance-id i-uf6isgy1aeg3ut4txhzc \
  --region cn-shanghai \
  --command 'docker inspect dexter-gateway --format "{{.Config.Image}} {{.State.Status}} restart={{.RestartCount}}"'
```

For an authorized restart of the current deployment (`.env` automatically
supplies `COMPOSE_PROJECT_NAME` and `COMPOSE_FILE`):

```sh
workbench exec \
  --instance-id i-uf6isgy1aeg3ut4txhzc \
  --region cn-shanghai \
  --command 'cd /home/eugene-krab && docker compose restart dexter-gateway'
```

For image or `.env` changes, recreate the container with `--no-build` after
preparing and validating the updated image/environment (restart alone does not
apply `.env` changes):

```sh
workbench exec \
  --instance-id i-uf6isgy1aeg3ut4txhzc \
  --region cn-shanghai \
  --command 'cd /home/eugene-krab && docker compose up -d --no-build --force-recreate dexter-gateway'
```

Note that `.dockerignore` does not exclude the untracked `releases/` directory
on ECS; if rebuilding an image on ECS while `releases/` exists, export committed
files via `git archive` into a temporary staging directory rather than running
`docker build` directly inside `/home/eugene-krab`. Future deployments must
inspect current mounts/configuration, verify `docker compose config`, and
preserve private state. No new deployment is implied by a documentation update.

As a preserved rollback safety net, `/home/eugene-krab/releases/notion-workspace-20261120-ecs02/rollback.sh`
and the prior snapshot image `dexter-gateway:notion-workspace-20261120-ecs02`
remain on ECS (see [the previous release record](../runs/2026-11-20-notion-workspace-ecs.md)
and [the first Notion deployment record](../runs/2026-11-17-notion-ecs-binding.md)).
Rollback preserves private Notion state and its key. Invoke it with appropriate
authorization, then verify container state and Feishu readiness.

The server has approximately 1.7 GiB RAM and no swap. Heavy container compilation
and full tests can cause resource pressure or OOM on this host. Run full checks
locally; use sequential resource-limited isolated tests and bounded live checks
on ECS. Do not report unfinished Linux full tests as passed.

Initial server authorization, ambiguity recovery and renewed authorization use
[the personal setup workflow](../workflows/notion-personal-setup.md). Normal
Notion use/refresh survives restart and does not depend on a local tunnel.
