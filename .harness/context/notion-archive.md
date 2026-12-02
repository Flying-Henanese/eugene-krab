# Notion Archive And Personal Authorization

`src/integrations/notion/` owns the optional downstream archive and the live
research workspace queries. The downstream archive and personal Feishu binding
passed ECS OAuth, database reuse and restart readback on 2026-11-17.
[Personal binding verification](../runs/2026-11-17-notion-ecs-binding.md)

Phase 2 has shipped read-only access to the research workspace from the bound
Feishu private chat. On 2026-11-20, the deployed backend verified the overview,
the dynamics list and the review/evidence join with the original ECS grant.
The local checkout also lets the bound chat capture completed research, request a
save, check or retry sync, and read archived reports and personal reviews. Live
Feishu acceptance and an ECS update for the archive write path are pending.
[Workspace deployment](../runs/2026-11-20-notion-workspace-ecs.md)
· [Archive scope](../plans/2026-11-16-notion-archive-spec.md)

Source boundaries:

- `src/integrations/notion/oauth.ts`: PKCE, callback, confirmation and refresh.
- `src/integrations/notion/service.ts`: target-bound archive and initialization.
- `src/integrations/notion/workspace-layout.ts` and `workspace.ts`: bound
  navigation, schema validation, and live workspace queries.
- `src/integrations/notion/mcp.ts`: protocol adapter, per-call capability checks
  and saved-view fallback.
- `src/tools/notion-workspace.ts`: four Agent tool schemas and descriptions.
- `src/integrations/notion/research.ts` and `service.ts`: completed-turn capture,
  immutable local originals, record selection and synchronization.
- `src/gateway/channels/feishu/notion-research.ts` and `src/tools/notion-archive.ts`:
  message-scoped write authorization and the model-facing archive tools.
- `src/integrations/notion/personal-setup.ts`: one personal caller, setup and repair.
- `src/integrations/notion/runtime.ts`: shared store, callback listener and worker.
- `src/gateway/channels/feishu/notion.ts`: trusted control commands, consumed by
  `handleFeishuInbound` in `src/gateway/gateway.ts` before ordinary message handling.

## Public application interface

- `NotionOAuth.begin(caller)` returns an expiring PKCE URL. `callback(url)` stores
  the connected identity without activating a binding. `confirm(caller, id)`
  requires the same account, sender and chat, within the transaction lifetime.
- `NotionArchiveService.connect(caller, grantId, root)` validates a confirmed
  grant and readable root. `initialize(caller, existing?)` creates or validates
  and reuses the related stocks/analyses databases, journaling writes. Optional
  explicit selection supplies existing database IDs. A root is reserved to one
  owner/chat within this deployment's store.
- `save(caller, completedRecord)` validates ownership, source chat, original hash,
  schema and supported content before atomically queuing the immutable snapshot.
  Reusing an ID with different content fails. No model-provided destination or
  credentials are accepted by this interface.
- `drain`, `status`, `retry`, `read`, `query`, `setWatchState`, `pause` and
  `disconnect` provide bounded archive operations. `query` is explicitly a
  paginated **local application index** for the current binding, with original
  metadata; it does not enumerate manually created Notion records. `read` fetches
  the latest remote page and manual review. Incomplete reads are not success.
- `setWatchState` journals its mutation, checks warnings/async completion and
  reads back the resulting property. `watchStatus` reports syncing, failure or
  verified saved state. Pending async watch tasks survive restarts; a conflicting
  requested state is rejected until the current request completes or is repaired.
- `NotionWorker` drains queued/interrupted writes and polls durable async tasks;
  other failures require explicit retry or repair. `stop()` prevents subsequent
  steps and waits for the current request; it cannot revoke an in-flight write.

## Workspace layout and relations

The bound root (来财 in the deployed example) provides three navigation pages.
Each page holds an inline linked view. The backend queries the bound sources
and applies the business filters in the tool contract.

| Navigation page | Data source | Fields and relations used by the Agent |
| --- | --- | --- |
| 我的关注 | 关注股票 | Stock identity, watch state, latest research summary and research date. |
| 近期动态 | 分析记录 | Records with `类型 = 动态跟进`. The `股票` relation points to 关注股票. Dates use `研究时间`; summaries also expose `数据截至` when present. |
| 待复判 | 复判事项 | Status and deadline; `股票` points to one stock, and `原判断` and `新证据` point to records in 分析记录. Only explicitly linked dynamics whose stock matches count as evidence. |

Initial discovery matches the three child titles exactly and requires the two
linked views to resolve to the bound stocks and analyses sources. The review page
needs one inline linked source and the root needs a unique canonical database
for that source. Archive initialization creates or reuses the stocks and analyses
pair. The three navigation pages and review source must already be set up.

The reader stores navigation page IDs and review database/source IDs per binding
version after schema validation. A later page rename keeps the binding, and the
overview returns current page titles. Reads revalidate database ancestry,
schema and relation targets; the overview also rechecks the navigation views.
Moving a recorded resource outside the root, replacing a recorded source or
breaking a relation can require repair. Preserve the `ek:v1:<logical-field>`
markers when renaming stocks or analyses fields. Reviews also accept the expected
Chinese field names when a marker is absent.

## Read-only Feishu workspace tools

- The gateway binds the workspace reader to the trusted inbound
  account/sender/chat if its confirmed connection is enabled and initialized.
  Each invocation rechecks that connection and honors cancellation. Model
  arguments provide search criteria only. Only the same verified caller can
  append text to a running turn with workspace access. CLI, WhatsApp, scheduled
  and delegated runs have no reader.
- The model receives the four application tool descriptions and input schemas.
  It selects an application `tool_call` from the Feishu question. The gateway
  uses the bound reader and acts as an MCP client of the hosted Notion server.
  The model receives summaries and page links and composes the Feishu reply.
  Notion's raw tools and the caller's binding are internal to the application.

| Application tool | Inputs and results |
| --- | --- |
| `notion_workspace_overview` | No arguments. Returns the root name and URL, plus name, URL and purpose for each navigation page. Relation validation happens in the backend. |
| `notion_list_watched_stocks` | Optional security and watch state. Defaults to 观察 and 重点关注. |
| `notion_list_recent_updates` | Optional security and calendar window. Defaults to seven days including today in Asia/Shanghai. Reads recorded dynamics. |
| `notion_list_reviews` | Optional security, review state (open by default), focus-only filter and evidence window. Open means 待复判 or 复判中. Returns the stock, deadline, original judgment and explicitly linked evidence. Omitting the evidence window also allows reviews without new evidence. |

The three lists query live rows, including manual Notion entries, and default to
six items (maximum ten). The archive service's separate `query` method uses the
local archive index. The runtime navigation summary gives the model page names,
links and purposes. The backend owns the field and relation contract.

## Feishu research archive

A completed financial research turn becomes eligible after Feishu accepts its
reply. The gateway passes the stable inbound message IDs and text in the order
used by the Agent. A late queue drain starts a separate turn and gets its own
reply. The archive retains the original visible text, a checksum, and metadata
derived from the report and available security evidence. It stores the original
encrypted and keeps an index scoped to the trusted chat and binding version.
Missing metadata can stay blank. Failed or cancelled research cannot silently
select an earlier report for “刚才”.

| User request | Application operation |
| --- | --- |
| `保存刚才的分析` | `notion_find_research_to_save` selects the latest eligible turn, then `notion_save_research` queues that record ID. |
| `保存研究 <recordId>` | Save the chosen completed report. `selection=recent` lists candidates when a reference is unclear. |
| `查一下 <recordId> 的同步状态` or `重试同步 <recordId>` | `notion_archive_sync` checks or retries the existing task. `queued` means accepted locally; `saved` includes the verified Notion link. |
| `查 SH:600519 的归档历史` | `notion_query_archive` returns bounded original metadata with record IDs, dates and cursor. |
| `读取归档 <recordId>` | `notion_read_archived_research` fetches Notion live, including any current personal review. The cursor binds to the content version and marks remote truncation. |
| `把 SH:600519 设为重点关注` | `notion_archive_watch` updates the watch state for the security indexed by this archive. |

Each write is checked against the explicit request in the current message. The
caller context, binding version and selected original come from the server. A
write request arriving during active research receives a busy reply and can be
sent again after the answer. It is kept out of the research original. Other
messages received while the write is handled run as a subsequent turn.

## Query access and completeness

- The overview uses `fetch` for pages and database metadata. The MCP adapter
  discovers tools and checks capabilities per operation. A restriction on rows
  does not disable fetch or change the stored OAuth grant.
- The workspace reader normally uses `query_data_sources` in `rows` mode with
  source filters. On a plan or quota restriction it uses `view` mode with a saved
  unfiltered table view from each queried canonical database. The adapter checks
  view configuration and source before and after pagination, reads at most
  three pages of 100 rows per source, and sorts the retrieved rows locally. The
  workspace reader applies the business filters to those rows. Exact-key
  reconciliation for archive writes still requires a complete, correctly
  filtered rows-mode response.
- A bounded result can be partial even when it has items or an empty list.
  Results carry `complete: false` for truncation, incomplete paging or unresolved
  relations. With an evidence window, a linked dynamic with a missing date can
  also make the result partial. A layout mismatch or invalid schema returns an
  explicit error. Treat an empty list as conclusive only with `complete: true`.
  [Query troubleshooting](../troubleshooting/feishu.md#notion-workspace-query-fails-or-returns-partial-data)

## Protocol and persistence

- Official `@modelcontextprotocol/client` v2, Streamable HTTP at
  `https://mcp.notion.com/mcp`, protocol pinned to `2026-07-28`. Tool names and
  input schemas are discovered; access restrictions are checked when the access
  tool exists. The adapter loads the Markdown reference when it opens and
  defers the filter schema until a rows-mode query needs it.
- SQLite holds connection versions, immutable accepted snapshots, stock/page
  indexes, operation journals and short-lived worker leases. It is independent
  of the memory index. Owner is a hash of trusted channel/account/sender; chat
  separately limits activation, grants and records. Missing identity fails closed.
- AES-256-GCM encrypts client registrations, PKCE transactions and tokens with
  per-record authenticated context. Rotating refreshes are coordinated and
  persisted; an uncertain refresh requires reconnection. Public errors omit raw
  provider messages and credentials.
- Every write is journaled before sending. Unknown create results are reconciled
  against the known root or an exact application key. Quota, ignored filtering,
  partial results, or lack of positive proof stop recovery; absence of a local ID
  never proves remote absence. There is no exactly-once transaction with Notion.
- Machine fields carry `ek:v1:<logical-field>` descriptions. The tested MCP
  schema does not expose all native property IDs. The adapter uses these stable
  logical markers, discovers current names on each run, and rejects missing,
  duplicate or changed-type markers. It does not claim native property-ID mapping.
- Before reading/updating known pages, validate the parent data source and root
  ancestry. Moved resources require repair. Pause/disconnect/rebind is checked
  before every later mutation; old tasks do not follow a new binding.
- Same-grant pause/resume retains its version and backlog. A confirmed new OAuth
  grant may replace credentials without changing the target version only when
  both the verified workspace/user identity and root match. Actual identity/root
  changes pause prior tasks and retain stale watch requests separately. Pausing
  or unlinking remains possible with invalid credentials and is idempotent.
- Original text remains in the immutable local snapshot. Chinese Markdown tables
  split at row boundaries with repeated headers; oversized single rows, malformed
  tables, unclosed code fences and unsupported HTML fail explicitly. Write
  warnings stop completion. Readback checks ordered text/link evidence before
  `saved`; personal review and notes are never replaced. The original source is
  not reconstructed from the rendered representation.

## Personal control and initialization

`NotionPersonalSetup.issue(root)` generates a 192-bit administrator ticket;
`claim` consumes it once from a trusted Feishu account/sender/chat. Possession
permits first enrollment. Later tickets cannot enroll a different caller, and
unlinking retains the enrollment. No manual chatId or model-provided identity
is used. Commands require ordinary private-chat text; rich-text `post` is ignored
by the current Feishu channel.

| Private-chat command | Behavior |
| --- | --- |
| `/notion pair <ticket>` | Consume a terminal-issued ticket and capture trusted identity. |
| `/notion status` | Show pending workspace/root, expired setup, or local connection/initialization state. It does not probe remote token health. |
| `/notion confirm <confirmation-id>` | Confirm the same caller, connect the chosen root and initialize databases. |
| `/notion pause` | Cancel pending setup and disable the binding; retain enrollment, credentials and remote history. |
| `/notion disconnect` | Cancel pending setup, disable the binding and remove the active grant/token; retain enrollment and remote history. |

Control messages are consumed before gateway body logging, session history,
queueing, processing cards or model execution, including when Notion is disabled.
The caller must match the enrolled account, sender and chat for management.

The initial setup has a ten-minute deadline from ticket issuance, including
pairing, browser authorization and the first chat confirmation. A callback does
not extend it or activate a binding. Live pending setup cannot be replaced;
completed confirmation IDs cannot reactivate paused bindings. Setup and token
rotation use cross-process store leases. The setup script owns no listener;
the gateway alone receives callbacks.

Fresh initialization discovers databases under the confirmed root. Unique
matches must pass ancestry, machine marker, field type and analyses-to-stocks
relation-target checks. Ambiguous names, incomplete root reads and incompatible
schemas stop without creating replacements. The adapter matches the exact
`url` attribute, not `data-source-url`.

For multiple valid pairs, an administrator can use
`scripts/notion-personal-initialize.ts` to call `completeInitialization(existing)`.
Selection must match root membership/names and cannot conflict with completed
initialization operations. This repair requires an already confirmed, enabled
connection whose grant/root still match the saved setup; it never confirms a
grant. A timely first confirmation remains valid for this repair after setup
expiry. Unconfirmed, paused, disconnected or replaced targets are ineligible.
Reusing databases does not import their existing rows into the local query index.

## Runtime and operations

Notion is opt-in: with all four configuration fields absent, no store, listener
or worker is started. Partial configuration is validated and may fail startup.

| Environment field | Meaning |
| --- | --- |
| `NOTION_ARCHIVE_KEY` | Required 32-byte base64 encryption key, kept independently from the database. |
| `NOTION_OAUTH_REDIRECT_URI` | Required registered callback URI; local/tunnel setup uses `http://127.0.0.1:17893/callback`. |
| `NOTION_OAUTH_LISTEN_PORT` | Listener port, default `17893`. |
| `NOTION_OAUTH_BIND_HOST` | Default `127.0.0.1`; explicit `0.0.0.0` is supported for container access. |

The runtime and administrator scripts use the same working directory, environment
and `.dexter/notion/archive.sqlite`. Do not generate a replacement key for an
existing database or mix formal state with `.dexter/notion-smoke/`.
`docker-compose.notion.yml` opts into container-wide listening behind a host
mapping restricted to `127.0.0.1:17893:17893`; the base Compose file alone does
not expose the callback. Alibaba Cloud Client forwards local 17893 to ECS 17893.
The registered URI remains the local browser's loopback address. Only initial
or renewed authorization needs that tunnel; normal server use and token refresh
do not require a running local computer. Public HTTPS callbacks need a reverse
proxy.

Use [the setup workflow](../workflows/notion-personal-setup.md) for local testing,
ECS setup, expiry and ambiguous-database recovery. The active ECS snapshot,
image, mounts and rollback commands are described in
[runtime/config](runtime-and-config.md) and the
[deployment run](../runs/2026-11-17-notion-ecs-binding.md).

## Verification evidence

- [Downstream phase 1](../runs/2026-11-17-notion-phase1.md): synthetic records,
  long Chinese tables, read/write and lost-response recovery.
- [Local personal setup](../runs/2026-11-17-notion-personal-local.md): real private
  chat, callback and original-chat confirmation.
- [ECS deployment](../runs/2026-11-17-notion-ecs-binding.md): independent server
  grant/key, explicit reuse, restart readback and user-confirmed final status.
- [ECS workspace queries](../runs/2026-11-20-notion-workspace-ecs.md): live
  overview, dynamics, linked review evidence and saved-view recovery with the
  existing server grant.

Focused checks: `bun test src/integrations/notion`,
`bun test src/gateway/gateway.feishu.test.ts src/gateway/channels/feishu`, and
`bun run typecheck`; full checks follow `../checklists/verification.md`.
The opt-in `scripts/notion-phase1-smoke.ts` accepts a dedicated test root and
optional `--lost-response`; it uses a synthetic caller and independent test state.
Its colocated key is test-only. Do not use it to enable a real chat or point it
at a production root. Latest validation counts and platform limits belong in the
run notes, not a permanent test-count promise here.
