# Troubleshooting: Feishu

## Message Ignored

Check:

- `chat_type` must be `p2p`.
- `message_type` must be `text`.
- `message.content` must be valid JSON containing a non-empty `text` field.
- duplicate `message_id` values are ignored within the dedupe TTL.

Primary parser/runtime path: `src/gateway/channels/feishu/runtime.ts`.

## Startup Fails

Check:

- `FEISHU_APP_ID` is set.
- `FEISHU_APP_SECRET` is set.
- Feishu channel is enabled in gateway config.
- `@larksuiteoapi/node-sdk` dependency is installed.

If live app credentials are unavailable, validate parser and outbound formatting tests instead of claiming live WSClient proof.

## Notion Workspace Query Fails Or Returns Partial Data

1. If tools are missing, verify that the message is ordinary text in the
   enrolled private chat and that `/notion status` reports 已连接 and
   数据库已初始化. This command reports local binding state. The workspace
   overview also tests live fetch and layout validation.
2. For `tool_unavailable:query_data_sources`, check the deployed release and
   the original grant's fetch access. In the 2026-11-20 incident, Notion
   reported `plan_required` for rows queries while fetch and saved-view queries
   succeeded with that grant. The fixed release checks capabilities per
   operation and uses saved views for plan or quota restrictions. If fetch
   succeeds and a query returns `workspace_unfiltered_view_required`, inspect
   the canonical database for the queried source and restore an unfiltered
   table view there. The linked navigation view can keep its user-facing filters.
3. For `workspace_layout_needs_setup`, verify the navigation pages and their
   linked sources against the binding. For schema, source or ancestry errors,
   verify the canonical databases, field markers and relation targets. Check
   IDs when same-named tables coexist. For `resource_inaccessible`, check
   access to the specific resource. For `reconnect_required`, use the
   [authorization workflow](../workflows/notion-personal-setup.md).
4. With `complete: false`, report the tool error or the available partial
   results. If paging or the result limit truncated a broad query, a narrower
   stock or date range may help. Rows mode can filter upstream. The saved-view
   path still scans at most 300 rows per source before applying those filters.
   An empty partial result leaves the question unresolved.

[Workspace contract](../context/notion-archive.md) ·
[Incident and recovery evidence](../runs/2026-11-20-notion-workspace-ecs.md)
