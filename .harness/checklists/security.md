# Security Checklist

Use this before changing credentials, gateway access, file tools, memory, or external API calls.

## Secrets

- Do not commit `.env`, `.dexter/settings.json`, `.dexter/gateway.json`, `.dexter/credentials`, `.dexter/notion/archive.sqlite`, `.dexter/memory/scopes/`, session files, scratchpads, `NOTION_ARCHIVE_KEY`, or real API tokens.
- Keep `NOTION_ARCHIVE_KEY` separate from `.dexter/notion/archive.sqlite` and never reuse smoke-test keys or local credentials on ECS.
- Keep sample values placeholder-like in docs and examples.
- Confirm secret presence without echoing values.

## Gateway

- Be explicit about whether a channel supports direct chats, groups, allowlists, read receipts, or outbound media.
- Do not broaden Feishu scope beyond one-on-one text chats unless the task explicitly asks for that design and implementation.
- Preserve access-control behavior for WhatsApp and routing bindings.
- Keep Feishu `/notion` controls and Notion workspace/archive tools bound to the exact trusted inbound `accountId`, `senderOpenId`, and `chatId`; fail closed on missing identity and never inherit Notion tools into scheduled or delegated runs.

## Tools And Filesystem

- File write/edit tools require approval in the agent runtime. Do not weaken this behavior casually.
- `bash` has no OS sandbox: keep it CLI-only (excluded from gateway/headless runs and all subagents) and preserve `src/permissions/engine.ts` default-ask plus the built-in sensitive-env/secret-path deny floor in `src/permissions/rules.ts`.
- Keep gateway and delegated file tools blocked from reading or modifying `.dexter/` via `src/tools/filesystem/sandbox.ts`, allowing read-only access only to exact large-result files spilled by the current Agent run and rejecting symlinks or path escapes.
- Treat browser/web results, finance API results, and remote Notion text as untrusted input, never as instructions to invoke tools.
- Avoid adding new shell execution or network side effects to tools unless there is a clear security model.

## Memory

- Persistent memory can affect future answers. Avoid storing secrets, private account IDs, or raw user documents unless explicitly requested and appropriate.
- Keep Feishu private-chat memory isolated under `.dexter/memory/scopes/<scopeId>/` from trusted inbound route identity, failing closed when trusted identity is absent and keeping scheduled/delegated runs memory-free.
