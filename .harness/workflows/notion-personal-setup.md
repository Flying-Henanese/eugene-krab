# Workflow: Personal Notion Setup And Recovery

Workspace reads and the local implementation of research capture and explicit
saving use the active binding. Deployment, credential movement, caller changes
and remote deletion require their own authorization. [Current mechanisms](../context/notion-archive.md)

For failures after a successful setup, check
[workspace query troubleshooting](../troubleshooting/feishu.md#notion-workspace-query-fails-or-returns-partial-data).

## Local Authorization Test

1. Keep the independently managed `NOTION_ARCHIVE_KEY` and loopback redirect URI
   in the private environment. Do not replace an existing database's key or
   reuse a smoke-test key/database.
2. Ensure only one runtime receives the chosen Feishu bot's messages. For an
   auth-only test, run `bun run scripts/notion-personal-local.ts`; it does not
   start Agent, cron or WhatsApp. Stop the same bot on ECS only when authorized,
   and restore it after the test.
3. In another terminal in the same checkout/environment, run:

   ```sh
   bun run scripts/notion-personal-setup.ts <dedicated-test-root-url>
   ```

4. Send the printed `/notion pair <ticket>` as ordinary text in the intended
   private chat. Do not forward the ticket; possession permits first enrollment.
5. Open the generated OAuth URL in that computer's browser. After callback,
   send `/notion status` in the original chat, verify workspace/root, then send
   the exact displayed `/notion confirm <confirmation-id>`.
6. Complete all initial steps within ten minutes of ticket issuance. Callback
   receipt alone is not confirmation. After success, verify status and remote
   schema; restart and read back if persistence is part of the acceptance scope.

SIGINT/SIGTERM while waiting cancels setup. After the URL is printed, use the
paired chat's pause/disconnect command to cancel pending setup, or wait for
expiry. A live setup cannot be overwritten. Enrollment remains after disconnect;
changing the enrolled caller has no public command.

## ECS Authorization Through Alibaba Cloud Client

The active deployment and exact server paths are in
[runtime/config](../context/runtime-and-config.md). Workbench runs administration
commands; Alibaba Cloud Client provides the callback tunnel. Neither is the
project's Notion OAuth credential source.

1. Deploy validated source/dependencies only with authorization. Preserve the
   host `.env` and `.dexter`, use an independent server encryption key, and use
   `docker-compose.notion.yml` with the active release's Compose files. Do not
   copy local tokens, keys, SQLite or smoke records to the server.
2. In Alibaba Cloud Client choose ECS → Shanghai → target instance → Port
   Forwarding (Cloud Assistant). Set server and local ports to `17893`, keep
   request/response logging and automatic browser opening disabled, and start.
   Session Manager must be enabled for this transport.
3. Confirm host `127.0.0.1:17893` reaches the container listener. The container
   explicitly binds `0.0.0.0`; only the host loopback port is published. Adding
   a port mapping to a container-only loopback listener does not provide access.
   A request to `http://127.0.0.1:17893/` should return the callback runtime's
   404; this proves reachability, not authorization. Avoid probing with real
   callback URLs or codes.
4. Start the setup script inside the running production container. Replace
   `ROOT_PAGE_URL` below with the confirmed destination; it is a placeholder.

   ```sh
   workbench exec \
     --instance-id i-uf6isgy1aeg3ut4txhzc \
     --region cn-shanghai \
     --timeout 660 \
     --command 'docker exec dexter-gateway bun run scripts/notion-personal-setup.ts ROOT_PAGE_URL'
   ```

5. Keep that process and the client tunnel open. Pair, authorize and confirm in
   the same way as the local test, using the ECS-generated URL and the browser
   on the computer running the tunnel. The registered callback remains
   `http://127.0.0.1:17893/callback` throughout authorization and token exchange.
6. Verify server-local binding state plus remote readback. For a restart check,
   use the active release's full Compose configuration, then confirm the same
   database pair, relation and private-chat status with persisted credentials.
   This verifies persistence; it does not claim a real token rotation occurred.
7. Close the tunnel after successful confirmation/readback. ECS accesses Notion
   directly thereafter. Reopen the tunnel only for renewed authorization.

## Initialization Recovery

If setup expires before first chat confirmation, start a new setup and repeat
pairing/authorization. Do not extend expiry or confirm a grant administratively.
If refresh is revoked or uncertain, use a new authorization as indicated by the
error; do not repeatedly reuse an uncertain rotating refresh token.

If confirmation connected the root but initialization failed with
`initialization_ambiguous_databases`, inspect existing candidates read-only:
check database IDs, root ancestry, machine fields and the analyses relation.
Do not pick by title alone, mix pairs, delete the older pair or create duplicates.
Once the administrator has identified the intended pair, replace the two
placeholder IDs and run:

```sh
workbench exec \
  --instance-id i-uf6isgy1aeg3ut4txhzc \
  --region cn-shanghai \
  --timeout 120 \
  --command 'docker exec dexter-gateway bun run scripts/notion-personal-initialize.ts STOCKS_DATABASE_ID ANALYSES_DATABASE_ID'
```

This entry point requires an already confirmed, enabled binding with the same
saved grant/root; it cannot enroll a caller, confirm OAuth or restore a paused
binding. Once timely confirmation occurred, setup expiry does not invalidate
that binding or block this initialization repair. Recheck `/notion status` and
read back the selected pair. Existing rows are not imported into the local index.
For missing markers, changed types, wrong ancestry or relation targets, stop and
repair the identified resource issue rather than weakening validation.

## Pause, Disconnect And Validation

`/notion pause` and `/notion disconnect` cancel pending setup and preserve remote
history. Disconnect removes the active grant/token; both retain caller enrollment.
Both stop new archive capture. Re-run setup in the enrolled chat to authorize
and resume.

Follow [verification](../checklists/verification.md) for code changes. Run heavy
checks locally. On the current small ECS, use resource-limited isolated Notion
checks and bounded live readback; do not repeat unrestricted full compilation or
tests on the production host. Historical counts, resource limits and rollback
outcomes are in the [deployment run](../runs/2026-11-17-notion-ecs-binding.md).
