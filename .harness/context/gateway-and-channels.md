# Gateway And Channels

Read this before changing Feishu, WhatsApp, routing, gateway config, chat formatting, or headless agent behavior.

## Gateway Scope

The gateway turns channel messages into agent runs and sends responses back to the originating chat. Channel-specific code belongs under `src/gateway/channels/<channel>/`; shared routing, sessions, access control, heartbeat, and agent-runner behavior belongs under `src/gateway/`.

## Channel Plugins

Existing channels:

- WhatsApp: `src/gateway/channels/whatsapp/`
- Feishu: `src/gateway/channels/feishu/`

`src/gateway/channels/index.ts` documents the extension shape: implement a channel plugin, register it in gateway bootstrap, and reuse the common manager lifecycle.

## Feishu Current Scope

This file is the current working context for Feishu changes. Consult `docs/superpowers/specs/2026-07-01-feishu-wsclient-design.md` only when you need the original design rationale or to revisit the initial scope.

Current Feishu behavior:

- Uses Feishu/Lark `WSClient` long connection.
- Credentials come from `FEISHU_APP_ID` and `FEISHU_APP_SECRET`.
- Accepts only `im.message.receive_v1` one-on-one text messages.
- Ignores non-`p2p` chats and non-text message types.
- Deduplicates message IDs with a TTL.
- Sends outbound answers through Feishu-specific outbound formatting.
- Can optionally send an updateable “processing” card before an agent run and replace it with the final answer. The schema and no-example fallback disable it, while the committed root `gateway.example.json` enables it for this project's Feishu-first deployment.
- Final card answers are paginated at a 28 KB safety budget and 80 elements per card. The first page replaces the processing card and later pages are sent as numbered continuation cards; without a processing card, long prose and table answers use the same multi-card path while ordinary short prose remains a rich-text post.
- Falls back to the existing standalone outbound path when processing-card creation or final update fails; empty answers and agent failures are best-effort updates to a terminal card state.

Private-chat memory:

- `src/agent/memory-policy.ts` derives a stable SHA-256 scope from the trusted
  Feishu `channel + accountId + chatId` route supplied in `scheduledTaskCaller`.
  Agent routing IDs do not change the memory scope. The gateway runner passes
  the same trusted context into initial and late queued follow-up Agents.
- Long-term and daily files plus `index.sqlite` live under
  `.dexter/memory/scopes/<scopeId>/`. Each Agent owns its scoped manager and
  closes it when its run completes, fails, or is cancelled. Scoped managers do
  not create process-wide caches or file watchers and refresh the index before
  search so edited/deleted content is not recalled from stale chunks.
- Initial context, memory tools and compaction flush use the same manager.
  Scoped indexing excludes the old global `messages/chat_history.json`; this
  phase does not introduce a new gateway transcript archive. Existing global
  memory/history is retained without automatic import. New scopes start empty.
- Requests without a trusted Feishu route fail closed for private memory.
  Other gateway channels have no private-memory integration in this phase.
  CLI remains on its existing local store; it cannot be selected by a gateway
  request. Global `memory.enabled=false` also disables scoped context/tools.
- Gateway file tools cannot read or mutate `.dexter/` state, including other
  scopes, old memory, transcripts and cron records. The read-only exception is
  an exact large-result file produced by the current Agent run; spilled results
  have separate per-run namespaces. Symlinks and path escapes are rejected.
- Gateway runs do not expose the process-shared browser (local-file navigation)
  or global heartbeat tool. Delegated workers inherit runtime-file restrictions
  and cannot restore private-memory tools or CLI shell access.

Scheduled Feishu tasks:

- A Feishu Agent run receives immutable trusted caller context containing the routed account, chat, and agent IDs. The cron tool uses that context to persist owner and delivery target; model-generated arguments cannot spoof either field.
- Feishu cron jobs use `sessionKey=cron:<jobId>` and `isolatedSession=true`. They do not reuse the originating session history, load or flush private memory, or receive memory tools. Generic file and delegated-tool restrictions also apply. They deliver through `CronResultDelivery` to the persisted `chatId`. Task instructions must contain the inputs required for execution; owner-memory access is deferred.
- Target-bound cron delivery never selects a recipient from recent session metadata. Version-1 targetless jobs stay explicit legacy records and use only an explicit WhatsApp compatibility path when needed. The global heartbeat has the same WhatsApp-only boundary and is never redirected to a recent Feishu chat.
- Actionable-result duplicate suppression remains process-local in this first release; a gateway restart can permit the same alert text once again.

Notion personal controls:

- `src/gateway/channels/feishu/notion.ts` consumes `/notion pair`, `status`,
  `confirm`, `pause` and `disconnect` before normal body logging, session metadata,
  Agent queues and processing cards. Disabled Notion controls are also consumed.
- Identity comes from inbound `accountId`, `senderOpenId`, `chatId`; missing sender
  identity fails closed. An administrator's one-time ticket permits first caller
  enrollment. Later management requires that exact caller, retained after unlinking.
- Ordinary private-chat text is required; `post` rich text is ignored. OAuth
  callback alone does not connect; original-chat confirmation gates binding.
- Initialization ambiguity is reported for administrator repair, not treated as
  an expired login. See [current mechanisms](notion-archive.md) and
  [setup/recovery workflow](../workflows/notion-personal-setup.md).
- Feishu private-chat runs get Notion workspace and research archive tools when
  the exact inbound account/sender/chat has an enabled, initialized binding.
  Only that caller can append text to the active turn. Completed, delivered
  research uses the original messages and per-turn final answer. Explicit
  archive writes get their own turn and do not authorize later messages.
  Scheduled and delegated runs do not inherit the Notion tools.

The current scope still excludes group chats, webhooks, images, per-tool progress
updates and general project-local allowlists.

## Gateway Config

Config is loaded from `.dexter/gateway.json` or `DEXTER_GATEWAY_CONFIG`. The local file is gitignored. When the default-path file is absent, the runtime validates root `gateway.example.json`, creates `.dexter/`, and copies the example once without overwriting future local changes. This project's example enables Feishu with its processing card and leaves WhatsApp on its enabled schema default. If the example is also absent, the runtime falls back to WhatsApp enabled and Feishu disabled. Explicit override paths are never initialized from the root example. Gateway model policy can come from JSON config or environment variables.

## Testing Targets

Gateway work should usually run a focused test subset before full `bun test`, for example:

- `src/gateway/config.test.ts`
- `src/gateway/access-control.test.ts`
- `src/gateway/routing/resolve-route.test.ts`
- `src/gateway/channels/feishu/*.test.ts`
- `src/gateway/channels/whatsapp/*.test.ts`

Run `bun run typecheck` after behavior changes.
