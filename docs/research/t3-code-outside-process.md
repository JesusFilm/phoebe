# What a T3 Code environment accepts from an outside process

Research for [#1200](https://github.com/JesusFilm/phoebe/issues/1200), read 2026-12-26 from the
[pingdotgg/t3code](https://github.com/pingdotgg/t3code) source at commit
`033208fda1df3fb645655aebd13b3d846dd91891` (`033208f`, main, committed 2026-12-26T16:57:14-08:00,
`apps/server/package.json` version `0.1.18`). Every claim cites the file that owns it. The local
install under `~/.t3/` was inspected read-only and is used only as corroboration, marked as such.
No live environment, relay or API was called and no thread was created.

This builds on [t3-code-remote-relay.md](t3-code-remote-relay.md), which covers the four routes,
pairing and the relay, and [t3-code-client-packaging.md](t3-code-client-packaging.md), which
covers the clients and push. Both were read from September trees. Since then the internals docs
were renumbered (`environment-auth.md` is now `04_environment-auth.md`, and so on) and three things
appeared that those notes could not have seen: an MCP endpoint for clients outside the
environment, webhook-triggered tasks, and a `t3 thread` command. Those three are the answer.

An "outside process" below means a program that is not a T3 Code client and not an agent the
environment launched. T3 Code's own docs call the MCP case an "outside agent"
([docs/user/outside-agents.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/outside-agents.md)).

## The short answers

1. **Yes, an outside process can open a thread and message an existing one, in three documented
   ways.** Over MCP at `https://<environment-address>/mcp` with the tools `t3_thread_launch` and
   `t3_thread_send`. By HTTP `POST` to a webhook task at `/api/hooks/:hookId/:token`. On the host
   itself with `t3 thread start` and `t3 thread send`. In all three a message is a prompt to the
   thread's agent. There is no call that posts a note for the person without an agent turn.
2. **Tailscale HTTPS and T3 Connect both work for a container on another machine. Plain HTTP on a
   LAN does not carry the MCP sign-in, and SSH only works as a shell.** T3 Connect needs outbound
   HTTPS from the container and nothing else. Tailscale needs the container on the person's
   tailnet. An MCP call needs the person's environment running when it is made, on either route.
   A webhook sent through T3 Connect can wait up to 24 hours for an offline environment when
   **Hold webhooks while offline** is on. A webhook sent over Tailscale cannot wait.
3. **The `/mcp` credential is a 30-day bearer token from an OAuth authorization-code flow with
   PKCE. It has no refresh grant.** A person approves each sign-in, in a signed-in browser or with
   a one-time pairing code, and picks read-only or a permission mode as the ceiling. A headless
   process can hold the token but needs a person again every 30 days. A webhook task needs no
   sign-in. Its URL holds a secret that lasts until the person rotates it.
4. **Opening a thread does not notify anyone. The thread's agent finishing, failing or asking
   does.** Desktop notifications come from the running app. Phone push needs T3 Connect on the
   environment and the phone, with **Publish agent activity** on. How the thread was created
   plays no part.
5. **Yes, there is a documented interface for this.** The "Outside agents" MCP endpoint, MCP
   events that an outside client can poll, stream or receive by webhook, webhook tasks, workflow
   webhooks, and the `t3 thread` and `t3 workflow` commands. The tools that act as a running
   thread, `delegate_task`, `create_threads` and `send_to_user` among them, are refused to
   outside clients.
6. **Something supported exists, so the unsupported routes are not needed.** The nearest one is
   the clients' own WebSocket RPC with a token from `t3 auth session issue`. It is the private
   protocol between T3 Code's server and its clients and it changed between September and
   December.
7. **T3 Code registers MCP servers per environment, with per-project overrides, and a remote
   HTTP server with a bearer header is a supported shape.** With the server #1199 added, a
   T3 Code thread can list and answer paused units when a person asks it to. Nothing starts
   that thread or alerts the person when a unit pauses.

## Three ways in

### The MCP endpoint for outside agents

The environment serves MCP at `/mcp`
([apps/server/src/httpCors.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/httpCors.ts)
line 22, `MCP_HTTP_PATH`). The same endpoint serves the agents the environment launches and
clients from outside. The server tells them apart by credential. A launched agent's request
carries a thread. An outside client's request carries a client session and no thread
(`McpInvocationScope`,
[apps/server/src/mcp/McpInvocationContext.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/McpInvocationContext.ts);
the outside scope is built in `layerMcpClientAuthenticator`,
[apps/server/src/auth/McpOAuth.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/auth/McpOAuth.ts)
lines 626 to 680, with `thread: undefined` and the capabilities `orchestration`, `worktree` and
`pull-requests`).

The two tools #1200 cares about are open to an outside client:

- `t3_thread_launch` creates a top-level thread. Its description says "Outside a thread:
  `projectId` or `scratch`", so an outside caller names a project on the environment or asks for a
  scratch folder. It takes a `title`, an optional `message` of up to 120,000 characters ("First
  prompt. Omit it and `attachments` for idle"), a `workspaceStrategy` that can make a worktree
  from a base ref, and a `clientRequestId` that makes a retry safe. It returns the `threadId` and
  a `link`
  ([apps/server/src/mcp/toolkits/project/tools.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/toolkits/project/tools.ts)
  lines 196 to 266).
- `t3_thread_send` messages an existing thread. Its default mode "starts an idle thread, steers a
  running turn, or queues"
  ([apps/server/src/mcp/toolkits/orchestrator/tools.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/toolkits/orchestrator/tools.ts)
  lines 297 to 308).

Around them an outside client also gets `t3_thread_list`, `t3_thread_read`, `t3_thread_wait`,
`t3_thread_update`, `t3_thread_interrupt` and the project tools (same two files). The user doc
gives the working pattern: "Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run
and follow work", and for a lost reply, "call `t3_thread_list` from the same session with the
original `clientRequestId`" (outside-agents.md).

What an outside client does not get is every tool that acts as the calling thread. The doc lists
`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*` and
`t3_worktree_handoff` as working "only … for agents running **inside** T3 Code"
(outside-agents.md). In the source those tools carry the annotation `hiddenFromOutsideClients`,
which is true only when the request has a thread (McpInvocationContext.ts lines 236 to 240), and
the handler refuses the call as well. The auth doc states the rule: "thread-only tools must still
refuse outside callers in handlers—hiding from tool listings is only discovery"
([docs/internals/04_environment-auth.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/internals/04_environment-auth.md)).
`send_to_user`, the tool that shows a person Markdown without a model turn, is one of them
([apps/server/src/mcp/toolkits/message/tools.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/toolkits/message/tools.ts)
line 38). So an outside client cannot put text in front of the person directly. It can only
prompt an agent, and the agent's reply or question is what the person sees.

The server refuses a read-only client every tool that changes the environment
(`refuseReadOnlyClient`,
[apps/server/src/mcp/McpToolAccess.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/McpToolAccess.ts)
lines 126 to 138). A client approved at a permission mode can start threads in that mode or a
narrower one and can message only threads whose modes are within its own (`startsThreads` and
`writesThreads`, same file).

### Webhook tasks

A scheduled task can have the schedule **On webhook**. The environment then serves
`POST`, `PUT`, `PATCH` and `GET` on `/api/hooks/:hookId/:token`
([packages/contracts/src/environmentHttp.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/packages/contracts/src/environmentHttp.ts)
lines 1194 to 1211; handler
[apps/server/src/scheduledTasks/webhookRoute.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/scheduledTasks/webhookRoute.ts)).
A request that passes the checks starts a run of the task. The task's prompt is a template the
person wrote, with placeholders for the request: `{{body.path}}`, `{{headers.name}}`,
`{{query.name}}`, `{{body}}` and `{{request}}`. The task's destination is "New thread each run",
"One thread (continue conversation)" or "One thread (fresh session each run)"
([docs/user/project-settings.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/project-settings.md),
"Scheduled tasks and webhooks").

What the route checks and limits, from webhookRoute.ts and
[apps/server/src/scheduledTasks/ScheduledTaskService.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/scheduledTasks/ScheduledTaskService.ts):

- The path token is the credential. An optional HMAC signature over the raw body can be required
  per task. A wrong signature gets `401 invalid_signature`, an unknown hook `404`.
- Bodies over 1 MiB get `413`. A task accepts 60 runs a minute, then `429`
  (`WEBHOOK_RATE_LIMIT_PER_MINUTE`, line 150).
- A **Duplicate request key** ignores repeats for 7 days. A **Coalesce key** with a window of 10
  to 3600 seconds runs once with the latest payload (project-settings.md).
- Placeholder values are wrapped in `<webhook-data-…>` tags and `$`, `@` and a leading `/` are
  neutralised, "so untrusted payloads can't invoke skills or commands" (project-settings.md).
- A managed policy can turn webhooks off with `webhookTasks: false`
  ([docs/user/managed-policy.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/managed-policy.md)).

The answer is `202` with a `deliveryId`. The sender learns nothing else from the response, not
the thread and not the outcome of the run.

Workflows, a Labs feature, have the same kind of webhook under the same path. A workflow is a
TypeScript file under `~/.t3/workflows/` on the environment, and `t3 workflow hooks` prints each
hook's secret path
([docs/user/workflows.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/workflows.md)).
A workflow can put a question to a person with `ask(...)`, with no agent turn, and the question
shows under **Needs you** on the Workflows page. That page is on web and desktop. See "What
reaches the person" for why this does not reach a phone.

### The `t3 thread` command on the host

"On the server machine itself, drive threads directly without OAuth" (outside-agents.md, "Host
scripts"):

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread list
```

The command is an MCP client of the running server. It reads the server's runtime state file,
issues itself a `full-access` MCP client session through the local auth store, calls
`t3_thread_launch` or `t3_thread_send` on `/mcp`, and revokes the session when it exits
(`withThreadTools`,
[apps/server/src/cli/thread.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/cli/thread.ts)
lines 276 to 331). It works only for a process with the environment's OS user and files, so it is
not a route for a container on another machine unless that container has a shell there.

## Routes from a container on another machine

The remote relay note has the four routes. This table says what each means for an outside
process.

| Route       | MCP endpoint                                        | Webhook task                                      | The person sets up                                           |
| ----------- | --------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| Direct, LAN | Not offered over plain `http://` off loopback       | Path is served, the app shows no URL for it       | Network access on, and the container on the same network     |
| Tailscale   | `https://<machine>.<tailnet>.ts.net/mcp`            | Same host, path `/api/hooks/...`                  | Tailscale HTTPS on, and the container on the tailnet         |
| SSH         | None. `ssh host t3 thread ...` runs the host script | None                                              | An SSH key that gives the container a shell on their machine |
| T3 Connect  | `https://<tunnel hostname>/mcp`                     | `<relay>/v1/hooks/<endpointKey>/<taskId>/<token>` | Sign in to T3 Connect on the environment and turn it on      |

Sources and detail:

- **The MCP sign-in needs HTTPS or loopback.** "OAuth requires `https://` or `localhost` (plain
  `http://` LAN/Tailscale addresses cannot complete OAuth)" (outside-agents.md). The client code
  that shows the MCP address agrees: "Agents only sign in over https or loopback, so a plain-http
  LAN address is not offered"
  ([packages/client-runtime/src/connection/presentation.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/packages/client-runtime/src/connection/presentation.ts)
  lines 178 to 193).
- **`t3 mcp url` prints the address on a headless host**, and `--json` says whether it is the
  T3 Connect address
  ([apps/server/src/cli/connect.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/cli/connect.ts)
  lines 701 to 765).
- **T3 Connect carries `/mcp` like any other path.** The tunnel fronts the environment's
  loopback origin, so the container needs outbound HTTPS and no account of its own. It never
  talks to the relay for MCP. "Cloud assistants (like ChatGPT or Claude) require **T3 Connect**
  enabled on the environment" (outside-agents.md).
- **Webhooks are the one thing the relay forwards.** "The one forwarded exception is automation
  webhooks … which give senders a stable URL while leaving token/signature verification to the
  environment"
  ([docs/internals/06_t3-connect.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/internals/06_t3-connect.md)).
  The public URL is built by `relayHookBaseUrl` (ScheduledTaskService.ts lines 166 to 177) and
  matches the relay route `/v1/hooks/:endpointKey/:hookId/:token`
  ([packages/contracts/src/relay.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/packages/contracts/src/relay.ts)
  line 1470). The doc says "A public URL requires a T3 Connect tunnel" (project-settings.md).
  With **Hold webhooks while offline** on, the relay keeps requests for an offline environment
  for up to 24 hours. Without it an offline environment returns an error.
- **The webhook path also answers on the environment itself.** The handler's own comment says
  "the URL can also be called directly" (webhookRoute.ts). Without T3 Connect the task has a
  `path` and a `url` of `null` (`webhookEndpoint`, ScheduledTaskService.ts lines 477 to 488), so
  a sender on the tailnet has to join the host and the path by hand.
- **SSH is a desktop feature, not a server one.** The remote relay note records that the desktop
  main process owns the tunnel. For an outside process SSH is only a way to run the host script.
- **The environment has to stay up.** The remote relay note covers `t3 service install`. A
  desktop app whose last window closes stops its local server unless the tray setting is on
  ([docs/user/remote-access.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/remote-access.md)).

## How an outside process signs in

### To the MCP endpoint

"MCP clients (`mcp-client`) are a separate audience. Outside agents authenticate on `/mcp` via
PKCE OAuth … with stateless client registration so unauthenticated callers cannot grow server
state. Users grant read-only access or a runtime-mode ceiling rather than raw scopes"
(04_environment-auth.md). The routes, all on the environment
(environmentHttp.ts lines 634 to 690):

```
GET  /.well-known/oauth-protected-resource/mcp
GET  /.well-known/oauth-authorization-server
POST /oauth/mcp/register      dynamic client registration, no client secret
GET  /oauth/mcp/authorize     redirects to the approval page
POST /oauth/mcp/approval      what the approval page reads
POST /oauth/mcp/decision      what the approval page submits
POST /oauth/mcp/token         authorization code for a bearer token
POST /oauth/mcp/revoke
```

The facts that matter for a headless process, from McpOAuth.ts and
[apps/server/src/auth/EnvironmentAuth.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/auth/EnvironmentAuth.ts):

- **One grant type.** `grant_types_supported: ["authorization_code"]`, PKCE `S256` required,
  `token_endpoint_auth_methods_supported: ["none"]` (McpOAuth.ts lines 96 to 110). There is no
  refresh token, no client-credentials grant and no device grant. The token response has
  `access_token`, `token_type`, `expires_in` and `scope` only (lines 599 to 604).
- **Redirect URIs must be HTTPS, or HTTP on loopback** (`parseRedirect`, lines 112 to 124). A
  headless client listens on `127.0.0.1` in its own container. The person does not have to reach
  that listener if the client supports pasting the code back, which is what the documented
  `claude mcp login t3 --no-browser` does (outside-agents.md).
- **The authorization code lives 60 seconds** (`AUTHORIZATION_CODE_TTL_MS`, line 58) and is
  spent when presented, valid or not.
- **Who can approve.** A browser already signed in to the environment with `access:write` and
  `orchestration:read`, the person's T3 Connect session on the hosted app when the request came
  in on the tunnel hostname, or anyone who types a one-time pairing code (`approve`, lines 477
  to 531;
  [apps/server/src/auth/mcpOAuthHttp.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/auth/mcpOAuthHttp.ts)).
  The pairing code comes from the **Sharing & access** settings page or `t3 auth pairing create`
  on the host and lives 5 minutes by default
  ([apps/server/src/auth/PairingGrantStore.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/auth/PairingGrantStore.ts)
  line 326).
- **What the token is.** A session with subject `mcp-client`, method `bearer-access-token`,
  device type `bot` and a 30-day life (`MCP_CLIENT_SESSION_TTL`, EnvironmentAuth.ts lines 93 and
  94; `issueMcpClientSession`, lines 1788 to 1811). It is a plain bearer token. It is not bound
  to a device key and no Clerk identity is checked when it is used.
- **What it carries.** The access levels are `read-only`, `approval-required`,
  `auto-accept-edits`, `auto` and `full-access`. Read-only maps to the scope
  `orchestration:read`. The middle three add `orchestration:operate`. Full access also adds
  `settings:write` and `source-control:write`
  ([packages/contracts/src/auth.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/packages/contracts/src/auth.ts)
  lines 270 to 290). The user doc names them "Read only" and "Supervised → Full access"
  (outside-agents.md). Launching or messaging a thread needs a level above read-only.
- **Where it works.** Only on `/mcp`. "Every non-`/mcp` HTTP and WebSocket route rejects
  `mcp-client` sessions" (04_environment-auth.md; `rejectMcpClientAudience`, EnvironmentAuth.ts
  lines 757 to 764). And `/mcp` accepts nothing else: "Only MCP client sessions are accepted
  here" (line 1748).
- **It does not renew.** "A client signs in again rather than refreshing a token, so a new
  sign-in is a new principal"
  ([apps/server/src/mcp/McpHttpServer.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/McpHttpServer.ts)
  lines 2028 to 2032). The user doc says "Sign-ins last **30 days**; revoke anytime in **Settings →
  Sharing & access**". The one session kind that renews on use is a peer link, which is another
  T3 Code environment signing in with the software id `t3code-peer-link` (EnvironmentAuth.ts
  line 97;
  [docs/internals/05_remote.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/internals/05_remote.md),
  "Peer links"). That is not meant for other programs.

So a headless process can hold the credential, and it can finish the exchange without a browser
on its own side. It cannot get or replace the credential without a person. Every 30 days someone
opens a link or supplies a fresh pairing code.

### To a webhook task

There is no sign-in. The secret is the token in the path, plus the HMAC secret if the task
requires a signature. The person sees the URL when they create the task and can replace it with
**Rotate** (project-settings.md). I found no expiry on the token. The grant is the narrowest of
the three. The holder can fire one task, whose prompt, project, model and permission mode the
person fixed.

### On the host

`t3 thread` signs itself in, as described above. Anything with the OS user's files can also run
`t3 auth pairing create` or `t3 auth session issue`. The auth doc assumes as much:
"`terminal:operate` and `orchestration:operate` already grant OS-user execution (which can
invoke `t3 auth session issue`)" (04_environment-auth.md).

## What reaches the person

T3 Code has no object called an inbox. A person sees threads in the sidebar with a status, gets
desktop notifications from the running app, and gets push on a phone. All three follow the
thread's state. None of them reads how the thread was created.

**Phone push.** The environment publishes each thread's state to the relay, and the relay
decides whether to push. The state comes from `projectThreadAwarenessV2`
([packages/shared/src/agentAwareness.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/packages/shared/src/agentAwareness.ts)
lines 148 to 249):

- The thread must be a listed thread. Subagent threads, side chats and workflow steps are not
  (`isListedThreadLineage`,
  [packages/contracts/src/orchestrationV2.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/packages/contracts/src/orchestrationV2.ts)
  lines 276 to 279). A thread from `t3_thread_launch` or from a webhook task is a listed thread.
- The phase is `waiting_for_input` when the agent asked a question, `waiting_for_approval` when
  it wants an action approved, `starting`, `running`, `completed` or `failed`. An idle thread has
  no phase. So a thread launched with no `message` publishes nothing.
- A completed run that was stopped, or a scheduled run that said nothing, is not announced.
- The relay alerts on four phases, each behind a preference on the phone: `notifyOnApproval`,
  `notifyOnInput`, `notifyOnCompletion`, `notifyOnFailure`
  ([infra/relay/src/agentActivity/agentActivityAlerts.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/infra/relay/src/agentActivity/agentActivityAlerts.ts)
  lines 48 to 63).

The publisher runs only when the environment is linked to T3 Connect and **Publish agent
activity** is on
([apps/server/src/relay/AgentAwarenessRelay.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/relay/AgentAwarenessRelay.ts)
line 541). The user doc lists the rest: sign in to T3 Connect on phone and host, turn on
**Device Notifications** on the phone, and "direct/Tailscale connections alone do not deliver
background push notifications". Alerts are muted while the phone app is in the foreground
([docs/user/mobile-notifications.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/mobile-notifications.md)).
Push therefore depends on T3 Connect even when the outside process reached the environment over
Tailscale.

**Desktop.** The packaging note found the notification is a web `Notification` raised by the
renderer. That still holds. The coordinator watches thread shells for each connected
environment and raises "Thread completed", "Approval needed", "Input needed", "Thread failed",
"Usage limit reached" or "Guest request". It skips the OS notification when the window is
visible and focused, when permission is not granted, or when the person's notification mode
turns it off
([apps/web/src/components/ThreadNotificationCoordinator.tsx](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/web/src/components/ThreadNotificationCoordinator.tsx)
lines 262 to 366). The desktop app has to be running and connected to the environment.

**What this means for a thread opened from outside.** The launch is silent. The first alert
comes when the agent's first turn ends, fails, or stops on a question. A prompt that tells the
agent to ask the person the paused question, with the tool it uses for questions, produces
"Input needed" on desktop and a `waiting_for_input` push on the phone. A prompt that has the
agent restate the question and stop produces "Thread completed". Either way one model turn runs
on the person's provider account before anything arrives.

**Workflow questions do not push.** A workflow `ask(...)` shows under **Needs you** on web and
desktop (workflows.md). The publisher above reads threads only, and a workflow's agent steps are
not listed threads. I found no notifier for a workflow question in
ThreadNotificationCoordinator.tsx, AgentAwarenessRelay.ts or agentAwareness.ts.

## Events back out

An outside client can learn what happened to a thread without polling `t3_thread_read`. The
environment exposes milestones as MCP events, and "bots can poll, stream, or subscribe via HTTPS
webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory)"
(outside-agents.md). The thread event types are `thread.run_settled`, `thread.needs_input`,
`thread.input_resolved`, `thread.guest_request`, `thread.guest_request_resolved` and
`pr.watch_wake`
([apps/server/src/milestones/MilestoneEvents.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/milestones/MilestoneEvents.ts)
lines 55 to 68). These are listed only to outside clients (`hiddenFromThreads`). The code cites
SEP-3415 for the event protocol.

A webhook subscription belongs to the client's session, so it ends with the 30-day sign-in
(McpHttpServer.ts lines 2028 to 2043). The receiver must have a public address. The transport
refuses private ranges and plain HTTP, and its block list includes `100.64.0.0/10`, which is the
range Tailscale addresses come from
([apps/server/src/mcp/McpWebhookTransport.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/McpWebhookTransport.ts)).
`T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS` on the server allows named hosts, and the doc presents it as
a testing aid. A Phoebe deployment reachable only on a tailnet would poll or
stream the events over its own connection to `/mcp`.

## The unsupported routes and why they are fragile

None of these is needed. They are listed so nobody builds on one by accident.

- **The clients' WebSocket RPC.** `t3 auth session issue` prints "a scoped bearer access token
  for headless or remote clients", with `--scope`, `--ttl` and `--label`
  ([apps/server/src/cli/auth.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/cli/auth.ts)
  lines 296 to 328). With `orchestration:operate` that token can open the socket described in the
  remote relay note and call `orchestration.launchThread` and `orchestration.dispatchCommand`
  (orchestrationV2.ts lines 4579 to 4603;
  [apps/server/src/auth/RpcAuthorization.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/auth/RpcAuthorization.ts)
  lines 51 and 69). The CLI command is documented
  ([docs/user/cli.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/cli.md)).
  The RPC contract is not documented for third parties. It has 284 methods in
  `packages/contracts/src/rpc.ts` at this commit and it changes. The remote relay note cited an
  HTTP route `/api/orchestration/dispatch` in September, and environmentHttp.ts has no such route
  now.
- **A hand-made MCP client token.** `t3 auth session issue` also takes `--subject`. From the
  code, a token issued with subject `mcp-client` and the scope `orchestration:operate` would pass
  `authenticateMcpClient` at the `approval-required` level (EnvironmentAuth.ts lines 1452 to 1478
  and 1739 to 1766), with any `--ttl`. No doc mentions this and I did not run it. It depends on a
  string constant staying the way it is.
- **Scripting the approval page.** `POST /oauth/mcp/decision` takes a pairing code and returns
  the redirect that holds the authorization code (mcpOAuthHttp.ts lines 205 to 217). A program
  with a fresh pairing code could run the whole sign-in with no browser. That route is the
  approval page's own API, and the pairing code still has to come from the person or from a
  shell on the host.

## The reverse direction: MCP servers a T3 Code thread can call

"T3 Code can add MCP servers to the agent sessions on an environment"
([docs/user/tools.md](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/docs/user/tools.md)).

- **Three ways to register one.** The **Tools** settings page, an agent calling
  `t3_mcp_server_update`
  ([apps/server/src/mcp/toolkits/environment/tools.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/apps/server/src/mcp/toolkits/environment/tools.ts)
  line 143), or the `mcpServers` key in the environment's `~/.t3/userdata/settings.json`.
- **Scope.** Per environment, with a per-project layer under `projectSettingsOverrides` that can
  add a server for one project or switch an environment server off there (tools.md, "Per
  project"). The mobile app can add a listed server to more environments, and "a server's saved
  secrets stay on the environment that has them".
- **A remote HTTP server with a bearer header is a supported shape.** The schema has a `stdio`
  transport and an `http` transport with `url`, `headers` and optional `oauth`
  ([packages/contracts/src/agentTools.ts](https://github.com/pingdotgg/t3code/blob/033208fda1df3fb645655aebd13b3d846dd91891/packages/contracts/src/agentTools.ts)
  lines 96 to 110). The doc's own example is
  `"headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }`. A header value is an environment
  variable reference or a value marked secret, which "goes to T3 Code's secret store, never into
  settings.json".
- **Which agents get it.** "Claude, Codex, Grok Build, OpenCode, GitHub Copilot and the ACP
  agents". Muse Code and Pi "aren't supported yet". Sessions pick up a change when they next
  start.
- **Names.** Lowercase letters, digits, `-` and `_`, up to 48 characters. `t3-code` and
  `t3-code-direct` are reserved (agentTools.ts lines 25 to 41).

The server #1199 added is a bearer-token HTTP MCP endpoint, so it registers as written:

```json
{
  "mcpServers": {
    "phoebe": {
      "url": "https://<deployment>/mcp",
      "headers": { "Authorization": "Bearer ${PHOEBE_TOKEN}" }
    }
  }
}
```

With that in place, any thread on the environment can call `list_paused`, read the question,
put it to the person and call `answer_paused`. The environment has to be able to reach the
deployment, which for a Phoebe remote means the person's machine is on the deployment's tailnet.
The Phoebe session lasts 30 days, so the header value needs replacing every 30 days.

What is still missing for "the question arrives in my inbox" is the start. An MCP server is
called by an agent that is already running. Nothing on the T3 Code side notices that a unit
paused. One thing a person can do with no further Phoebe change is a scheduled task on an
interval whose prompt is "call `list_paused`; if nothing is waiting, reply with nothing". A run
with no reply "moves its thread to Settled without a completion alert" and a run with a reply
alerts as usual (project-settings.md, "Quiet runs"). That is polling, it costs a model turn per
interval, and the delay is the interval.

## What is unknown or unverified

- **Nothing here was run.** Every statement about behaviour is from reading the source and docs
  at `033208f`. I did not sign a client in, launch a thread or fire a webhook.
- **Whether the server refuses the MCP sign-in over plain HTTP, or only the clients do.** The
  user doc says it cannot complete and the app does not offer the address. I found no check of
  the request scheme in McpOAuth.ts, which derives the issuer from the request's own origin.
- **Whether a webhook task's token ever expires.** I found a rotate action and no expiry in
  ScheduledTaskService.ts, but did not read all 3,000 lines of it.
- **Whether `t3 auth session issue --ttl` has an upper bound.** `SessionStore.issue` uses the
  value as given (lines 742 to 744). A managed policy may cap it. Not traced.
- **Whether a managed policy can turn off outside MCP clients as a whole.** I saw a ceiling on
  the permission mode (`maxRuntimeMode`) and a switch for linked environments, and did not find
  a switch for outside clients. Not traced through the policy schema.
- **How SEP-3415 events behave in a real MCP client.** The event protocol is a proposal the code
  cites. Which client libraries implement it was not checked.
- **The exact text of the hosted approval page and what it asks of a person with no T3 Connect
  account.** Only the environment side of the redirect was read.
- **Release status.** The docs describe outside agents, webhook tasks and `t3 thread` with no
  Labs flag. Workflows are marked Labs. Which release first shipped each was not traced, since
  the clone was shallow.

**Local corroboration.** `~/.t3/userdata/server-runtime.json` on this machine reports
`serverVersion` `0.1.18`, the version of `apps/server/package.json` at the commit read, with a
loopback origin. `settings.json` there has no `mcpServers` key. This note was written from a
thread on that environment, and the tool list the thread received included `t3_thread_launch`,
`t3_thread_send`, `delegate_task` and `send_to_user`, which matches the in-thread list above. No
secret, token or session file was opened.

## What this means for #1200

The fact #1200 was waiting on exists: T3 Code accepts thread launches and messages from outside,
on documented routes. The options, from most to least supported, with what each costs.

1. **A webhook task per person, with the #1199 server for the answer.** The person creates one
   task with the schedule **On webhook**, writes a prompt such as "A Phoebe unit is paused on
   question `{{body.question.id}}`: `{{body.question.text}}`. Ask me this question, then call
   `answer_paused` with that id and what I say", and gives Phoebe the URL. Phoebe `POST`s JSON
   with the question's id and text when a unit pauses. `answer_paused` takes both, and the id is
   what tells two units with the same question apart.
   - Phoebe builds an outbound HTTP call, a secret to hold the URL, an optional HMAC signature,
     and a retry on `429` and `5xx`. No OAuth and nothing to renew.
   - The grant is the narrowest on offer. Phoebe can fire one prompt the person wrote, in the
     project and permission mode the person chose.
   - The public URL needs T3 Connect on the person's environment, which push to a phone needs
     anyway. On a tailnet alone Phoebe can call the path on the environment's Tailscale HTTPS
     address, and the person has to assemble that URL.
   - It cannot update a thread per unit. The destination is a new thread for each request or one
     thread for all of them. A coalesce key merges repeats for the same unit into one run.
   - Phoebe gets a `deliveryId` back and nothing else, so it learns the answer only when the
     thread calls `answer_paused`.
   - Each question costs one model turn on the person's provider account.
2. **Phoebe as an outside MCP client of the person's environment.** Phoebe calls
   `t3_thread_launch` once per paused unit, keeps the `threadId`, calls `t3_thread_send` when the
   unit's state changes, and reads `thread.input_resolved` or `t3_thread_read` to follow it.
   - This is the only route that gives "opens or updates a thread" as #1200 words it.
   - Phoebe builds an MCP client with OAuth registration, PKCE and a loopback or pasted-code
     redirect, and stores a bearer token per person as a secret.
   - A person approves the sign-in every 30 days. Nothing in the source lets Phoebe renew it.
   - The grant is broad. At the lowest level that can launch a thread, Phoebe can start agents
     on the person's machine in any project there, in `approval-required` mode. A full-access approval
     lets it start agents that run commands unasked.
   - It needs HTTPS to the environment, so Tailscale HTTPS or T3 Connect.
   - Same model turn per question as option 1.
3. **Pull only: the #1199 server and a T3 Code scheduled task that polls it.** Nothing to build
   in Phoebe now that #1199 is merged. The person pays for it with a model turn per interval and a delay of
   up to one interval. It can come first because it needs no decision on #1200.
4. **The host script over SSH.** `ssh <host> t3 thread start <project> "<question>"` works with
   no OAuth. It hands Phoebe a shell on the person's machine, which is a larger grant than any
   of the above, and Phoebe has no SSH client today.
5. **The private RPC, a hand-made token, or a scripted approval.** Unsupported and likely to
   break on a T3 Code update. Not worth building on.

Three things from #1200's open questions that the T3 Code source does not settle:

- **Which person's environment a question goes to.** T3 Code has no directory of people. An
  environment belongs to whoever runs it, and each option above is one credential per
  environment. Phoebe would hold a mapping from a person to a webhook URL or to an MCP address
  and token, and choose by its own rule, for example the issue's assignee.
- **Taking the branch over.** A thread from `t3_thread_launch` can start in a worktree made from
  a base ref if the person's environment has the repository as a project. Phoebe would have to
  know that project's id on that environment, which it can read with `t3_project_list` under
  option 2 and cannot read under option 1.
- **What is left now that #1199 has landed.** The answer path is done by #1199. What #1200 still has to
  build is only the start: one outbound call when a unit pauses, to a webhook URL under option
  1 or to `/mcp` under option 2.
