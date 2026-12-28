# Remote access over Tailscale

**Who this is for:** anyone who wants to see a Phoebe deployment from another
machine. It covers what the deployment serves, how to pick between the two
Tailscale arms, how a device pairs, what a session is and how it ends, and what
`phoebe doctor` says when any of it is wrong. For the companion's own screens
see [`console.md`](console.md); for the fields see
[`configuration.md`](configuration.md#remote-access-remote).

Until this feature, the deployment container listened on nothing. The console
read a local install through `compose exec`, and a deployment anywhere else was
out of reach. This changes one policy, and only one: with a `remote` block in
the root config, the container listens, on loopback or on a Unix socket, behind
your Tailscale, and answers only a device that has paired with it. Nothing off
the tailnet reaches it. Nothing on the LAN reaches it. Funnel is never used.
With no `remote` block the container is byte for byte the container it was.

## What a remote deployment is

A **remote** is a deployment the companion reaches over the deployment API
instead of over `compose exec`. The deployment serves three things and nothing
else:

- An open **descriptor** at `/.well-known/phoebe/deployment`, so a device can
  tell what answers at a link before it spends a code.
- `/api`, every route behind a bearer token the device got by pairing.
- `/mcp`, the same deployment as MCP tools, behind the same bearer token
  ([Agent clients over MCP](#agent-clients-over-mcp)).

There is no console served from the deployment, no sign-in page, and no cookie.
A browser that opens the deployment's URL gets one plain line saying what it is.
The companion is the client of the API; a mobile companion is a later effort and
will speak the same API. An agent client uses `/mcp`.

A **route** is one way of reaching a deployment. A folder on this machine is the
local route, read over `compose exec`. A paired record is the remote route, read
over the API. One deployment can have both, and the companion shows both.

## The two arms

Tailscale has to run somewhere, and the `remote` block says where.

| Arm       | Where Tailscale runs                                    | Pick it when                                                                                                     |
| --------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `sidecar` | A `tailscale/tailscale` container beside the deployment | The host is a server with no Tailscale of its own, or you want the deployment to be its own node on the tailnet. |
| `host`    | The machine's own Tailscale                             | The host already runs Tailscale: a laptop, a desktop, a box you log into.                                        |

On the sidecar arm the deployment is a node of its own, named after the Compose
project (`phoebe` unless you set `TS_HOSTNAME` or `COMPOSE_PROJECT_NAME`), at
`https://<name>.<tailnet>.ts.net`. The listener is a Unix socket Serve proxies
to; no TCP port exists at all, because in Tailscale's userspace mode an
unserved tailnet port is forwarded to loopback and a loopback listener would
answer every device around Serve.

On the host arm the deployment is reached through the machine's own node, at
`https://<machine>.<tailnet>.ts.net`, with a port on the end when `httpsPort`
is not 443. The container publishes its listener on the host's loopback and
nowhere else, and `tailscale serve` on the host proxies to it. Two deployments
on one host take two `httpsPort`s.

## The `remote` block

```ts
remote: { tailscale: "sidecar" },
// or
remote: { tailscale: "host" },
remote: { tailscale: "host", port: 7463, httpsPort: 443 },
```

| Field       | Arm    | Default | Meaning                                                                                           |
| ----------- | ------ | ------- | ------------------------------------------------------------------------------------------------- |
| `tailscale` | both   | none    | Where Tailscale runs: `"sidecar"` or `"host"`.                                                    |
| `port`      | `host` | `7463`  | The loopback port the host publishes the container's listener on.                                 |
| `httpsPort` | `host` | `443`   | The tailnet-side port Serve listens on. Change it when 443 on this machine serves something else. |

Both port fields are refused on the sidecar arm, where
`container/tailscale/serve.json` is that arm's truth. Inside the container the
port is always 7463.

The block is root-only and boot-time. The engine never reads it, no `PHOEBE_*`
variable overlays it, a config edit from the console refuses it, and a change
takes effect at the next `phoebe stop` and `phoebe start`. The doctor `remote`
check says so while the running services do not match the file.

## Setting it up

`phoebe init` scaffolds three files beside `compose.yml`, all inert until the
block appears:

- `container/compose.tailscale-sidecar.yml`, the sidecar arm's overlay.
- `container/compose.tailscale-host.yml`, the host arm's overlay.
- `container/tailscale/serve.json`, what the sidecar's Serve proxies.

`compose.yml` itself is unchanged. An install scaffolded before this feature
re-runs `phoebe init`, which creates the three files and leaves everything
that exists alone.

### The sidecar arm

Three lines in `.env`, which `.env.example` carries commented out:

```sh
TS_AUTHKEY=tskey-client-xxxxx?ephemeral=false&preauthorized=true
TS_EXTRA_ARGS=--advertise-tags=tag:phoebe
# TS_HOSTNAME=            # the node's name; defaults to the Compose project name
```

The key is tagged and non-ephemeral. The simplest source is an OAuth client in
the Tailscale admin console with the `auth_keys` scope and `tag:phoebe` among
its tags; its secret goes in as shown, with the query string on the end, which
is what Tailscale's own examples do. The tag has to exist under `tagOwners` in
your tailnet policy:

```json
"tagOwners": { "tag:phoebe": ["autogroup:admin"] }
```

Tagging moves the node from a person's identity to the tag, which also turns
node-key expiry off, so the deployment does not fall off the tailnet in six
months. Then:

```sh
phoebe stop
phoebe start
```

`phoebe start` adds the sidecar overlay to the Compose argv. The sidecar joins
the tailnet, applies `serve.json` once the node has a certificate domain, and
the bootstrapper learns the node's name over the daemon's socket, which the two
containers share. `phoebe status` prints the URL on its remote line once it has
one. The first HTTPS request to the node orders its certificate through Let's
Encrypt, which takes tens of seconds; after that it is instant.

### The host arm

Nothing in `.env`. `phoebe start` adds the host overlay, which publishes the
container's listener on `127.0.0.1:<port>` and nowhere else (inside the
container it listens on all of its own interfaces, since Docker forwards a
published port to the container's address, not its loopback), waits up to
thirty seconds for the bootstrapper to start listening, and then reconciles
Serve:

1. Finds the `tailscale` CLI: on `PATH`, then the macOS App Store bundle at
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, then `tailscale.exe`
   through WSL interop.
2. Reads `tailscale status --json`. Anything but `Running` is refused with the
   state named; a logged-out node is reported as logged out, not as a MagicDNS
   problem.
3. Reads the deployment's own descriptor off the loopback port, so it knows
   which deployment it is about to serve.
4. Reads the existing Serve mappings. **A mapping on `httpsPort` that points
   anywhere other than this deployment's loopback port is refused and named.**
   `tailscale serve --bg` would silently replace it; on one of our machines it
   did, so `phoebe start` never does.
5. Probes `https://<machine>.<tailnet>.ts.net[:httpsPort]`. Nothing answering,
   or a 502, 503 or 504 (a stale mapping to a backend that is gone), means it
   runs `tailscale serve --bg --https=<httpsPort> http://127.0.0.1:<port>`. The
   deployment's own descriptor means the mapping is already right and is left
   alone. Anything else answering is refused and named.
6. Waits up to a minute for the first-request certificate, probing each second,
   then prints the URL.

The URL is handed into the container, where the bootstrapper's report carries
it from then on. `phoebe pair` runs the same reconcile before minting, so a
link never names a URL nobody can open.

Platform notes:

- **Linux with Docker Engine.** Works as described, nothing extra.
- **macOS with Docker Desktop.** Works on the App Store, standalone and
  open-source builds; Docker Desktop honours the `127.0.0.1` bind. The App
  Store build keeps its CLI inside the bundle, which the ladder above finds.
- **Windows with Docker Engine inside WSL2.** In the default NAT networking
  mode, WSL forwards the container's `127.0.0.1:7463` publish to Windows
  loopback and the Tailscale service reaches it through `tailscale serve`; no
  Tailscale client inside the distro is needed, and you should not run one
  alongside the Windows client. Confirmed on a Windows 11 machine with Docker
  Engine in an Arch distro. Mirrored networking mode is untested and not
  supported, since Microsoft documents a published-port failure under it.

Stderr from the `tailscale` CLI is classified (logged out, permission denied,
no handler, unknown) and never quoted, because it can carry an auth key.

## Pairing

A device pairs by spending a one-time **pairing code**. A code is twelve
characters of Crockford base32, shown as `XXXX-XXXX-XXXX`, spendable once,
for five minutes. At most eight can wait at a time.

### From a shell

```sh
phoebe pair              # a read-only session
phoebe pair --operate    # a session that may also change the deployment
```

prints the pairing link, the code on its own for typing, the scopes, and when
it stops being spendable:

```text
https://beast.tail4f2c.ts.net/pair#code=7QW2-9XK4-M3PR

  code    7QW2-9XK4-M3PR
  scopes  read
  spendable for 5 minutes, until 14:05
```

`--json` prints the same as one object. Nothing serves `/pair`; the path exists
so the companion can take the whole link in one paste, and so a future mobile
app can claim it. The fragment never reaches the deployment.

The verb runs as root inside the container, through
`docker compose exec -u root`, and refuses otherwise. That is the gate that
keeps a tenant agent from minting itself a session: the code's hash passes to
the bootstrapper through `/run/phoebe-mint`, a root-owned directory the image
carries on no volume, and uid 10001 cannot write there. The bootstrapper picks
the file up, acknowledges it, and the root process prints. The reasoning is
recorded in
[ADR 0002](adr/0002-pairing-codes-are-minted-root-only-through-a-file-drop.md).
Under a `deployment` block with custom lifecycle commands the host verb refuses
and prints the `docker exec -u root <container> phoebe pair` line to run by
hand.

### From the install tab

On a local install's install tab, a **Remote** step follows Run. With no
`remote` block it says what to add to `phoebe.config.ts`. With one, once the
install runs, it offers two buttons. **Pair this companion** mints with
`--operate` and spends the code itself; nobody sees it, and the deployment's
host appears on the rail. **Link for another device** mints a read-only code
and shows the link, the code in large type, a copy button for each, a QR of
the link, and when it stops being spendable. The run's lines say "code minted"
and never the code.

### In the companion

**+ add remote** at the foot of the rail opens one modal with one field, which
takes the pairing link or a bare address; a bare address shows a code field.
Plus a label for this device, which is what the deployment's devices list will
show. The companion reads the descriptor first, then spends the code, and says
where the row landed: a new host section, an existing one, or a second route
for a folder already on this machine.

What can go wrong, one line each: nothing answered (is the host on your
tailnet, and is Phoebe started with a `remote` block; or Tailscale is off on
this machine); something answers but is not a Phoebe deployment; the code was
not accepted (single use, five minutes, mint another); the deployment speaks a
newer protocol than this companion (update it).

**Pair again** on a blocked row opens the same modal with the address filled
in. The record keeps its label, its last report and what it has already
notified you about.

## Scopes and sessions

A **session** is one paired device's or agent client's standing with one
deployment: a bearer token, a scope, an expiry. Scopes are fixed when the code
or the session is made:

| Scope     | May                                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------------------- |
| `read`    | Read the report and the stream, see its own session, sign out.                                                    |
| `operate` | Everything `read` may, plus edit a config field, set or clear a secret, run doctor, and list and revoke sessions. |

Over MCP, a scope decides which [deployment tools](#the-deployment-tools) the
session is offered.

A session lasts 30 days. The token exists once, in the pair response or in what
`phoebe pair --mcp` prints; the deployment keeps its SHA-256 in
`state/sessions.json` on the data volume, and the companion keeps the token in the OS keyring. From three days before expiry
the row says so; after it, the row is blocked until you pair again.

A device changes its scopes by pairing again with a new code: **Pair again**
on the companion's session card, with a code minted for the scopes wanted. The
companion ends its old session on the deployment as the new one lands, so a
device that paired again to give up `operate` does not keep it in the devices
list. When the deployment cannot be reached for that, the old session expires
on its own.

### The devices list

Every session shows in the **Devices** panel on the deployment's overview, on
remote routes and on local installs that carry a `remote` block: label, device
and OS, who paired (the Tailscale login Serve supplied, when it did), scopes,
last seen, expiry. A session `phoebe pair --mcp` made has the device type
`agent` and no OS. Each row has a revoke, which needs `operate`; your own row
has sign out instead. Expired rows stay listed until the next write, greyed,
and can still be revoked.

### Ending a session

| Who            | How                                                                     |
| -------------- | ----------------------------------------------------------------------- |
| The device     | **Remove** on the companion's session card. The row goes.               |
| Another device | **Revoke** on the devices list, with `operate`.                         |
| A shell        | `phoebe sessions` lists; `phoebe sessions revoke <id>` or `--all` ends. |

A revoked device gets a 401 on its next request and its stream closes at that
moment. Revoking yourself through the list is refused; sign out on your own
row, or Remove, is for that.

`phoebe sessions` runs as the container's unprivileged user, never root. A
revoke from a shell is carried out by the bootstrapper, through a request file
under `state/`, so the sessions file keeps one writer. That matters for the
next paragraph.

### The forgery limit

Everything in the container shares uid 10001, so a tenant agent that has
decided to misbehave can read `state/sessions.json`, and could append a row
whose token hash it chose. No key or signature mends that in this model;
anything the bootstrapper could check with, a child can read. What the
deployment does instead is make it visible. The bootstrapper keeps the last
bytes it wrote, and a file that differs on the next read sets `tampered` in the
report, fails the doctor `remote` check, and puts a red banner over the devices
list. Across a relaunch it cannot tell, and says nothing. Every row shows in the
list, so a forged one is on the page you look at.
[`trust.md`](trust.md#one-container--one-trust-domain) records it beside the
other model-A limits.

## Agent clients over MCP

An **agent client** is a program you drive an AI agent through, outside Phoebe.
A deployment with a `remote` block serves MCP to one at `/mcp`, on the same URL
as the API. A thread there can read what the factory is doing, answer a paused
unit and wake a pipeline. The endpoint has no setting of its own. A deployment
with no `remote` block serves no MCP.

The machine the client runs on must be on your tailnet.

### Making a session for one

```sh
phoebe pair --mcp --label laptop              # the reading tools
phoebe pair --mcp --label laptop --operate    # the changing tools too
```

This makes the session itself, so there is no code to spend. It prints the
endpoint, the token, and an MCP server entry to paste:

```text
https://beast.tail4f2c.ts.net/mcp

  token    <token>
  label    laptop
  scopes   read
  expires  2027-01-26

The token is not shown again. Add this to your agent client's MCP servers:

{
  "mcpServers": {
    "phoebe": {
      "type": "http",
      "url": "https://beast.tail4f2c.ts.net/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

`--json` prints the same as one object, with the entry under `serverEntry`.
`--label` is required. The devices list shows the label, and so does the comment
that an answer through the session leaves on the issue or pull request.

The verb has the root-only gate the [pairing code](#from-a-shell) has, and it
refuses the same way under custom lifecycle commands. The token is generated in
the root process. Only its hash reaches the bootstrapper.

The session lasts 30 days and does not renew. When it expires, run the verb
again and replace the token in the client. To end it sooner, revoke it like any
other session. The client's next call then gets a 401.

A session made by pairing a companion works on `/mcp` too, with its own scopes.

### Two examples

Any client that can send a header to an MCP server over HTTP can use the entry.
If you add more than one deployment, give each its own name in place of
`phoebe`.

**Claude Code.** Add it for every project on this machine:

```sh
claude mcp add --transport http --scope user phoebe https://beast.tail4f2c.ts.net/mcp \
  --header "Authorization: Bearer <token>"
```

Do not commit the token in a repository's `.mcp.json`.

**T3 Code.** Add the server under **Settings → Tools** with the URL and an
`Authorization` header of `Bearer <token>`. Mark the value **Secret** so T3 Code
keeps it in its secret store. Agent sessions pick the server up when they next
start.

### The deployment tools

| Tool            | Scope     | Takes                                                                      | Returns what this route returns |
| --------------- | --------- | -------------------------------------------------------------------------- | ------------------------------- |
| `get_report`    | `read`    | nothing                                                                    | `GET /api/report`               |
| `query_history` | `read`    | `cell`, `kind`, `outcome`, `provider`, `model`, `since`, `before`, `limit` | `GET /api/history`              |
| `list_paused`   | `read`    | nothing                                                                    | `GET /api/paused`               |
| `answer_paused` | `operate` | `questionId`, `text`                                                       | `POST /api/paused/:id/answer`   |
| `cancel_paused` | `operate` | `questionId`                                                               | `POST /api/paused/:id/cancel`   |
| `wake`          | `operate` | `tenant?`, `pipeline?`                                                     | `POST /api/wake`                |
| `observe`       | `operate` | `tenant?`, `lookback?`                                                     | `POST /api/observe`             |

Each tool runs its route's code and returns the route's JSON body as text. A
`conflict`, `refused` or `unavailable` outcome is a normal result. The call is an
error only when the request itself was turned away, such as for a bad argument.

`query_history` returns at most 50 records a call, whatever `limit` says. When
`nextBefore` is not null, call again with the same filters and `before` set to it.

A `read` session is not offered the changing tools, and a call to one by name is
refused. There are no tools for config, secrets, doctor, stopping or starting
the fleet, sessions, logs or bench.

**Who answers a question.** A paused unit's question is for a person. The
description of `answer_paused` tells the agent to put the question to you and
to send what you said. Nothing enforces that. If an agent must not be able to
answer, give it a `read` session. An answer or a cancel through an `agent`
session leaves a comment that says so and names the session's label.

### The transport

MCP's Streamable HTTP, with requests and responses only. A `POST` gets JSON
back. A `GET` or a `DELETE` gets 405, because the deployment pushes nothing to a
client and holds no stream open for one. A missing, unknown, revoked or expired
token gets the API's 401. Bodies are capped at 64 KiB.

## The API, for another client

Everything is JSON. The descriptor is open; everything under `/api` takes
`Authorization: Bearer <token>`.

| Route                                | Scope     | Answers                                                                                                                    |
| ------------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /.well-known/phoebe/deployment` | open      | `{ deploymentId, name, protocol, version, arm, mcp }`                                                                      |
| `POST /api/pair`                     | open      | `{ token, expiresAt, scopes, deploymentId }`, or `400 { error: "code-rejected" }`                                          |
| `GET /api/report`                    | `read`    | `{ report, builtAt }`; `report` is null before the first write                                                             |
| `GET /api/events`                    | `read`    | Server-sent events: the latest report on connect, one per change, a comment every 25 s                                     |
| `GET /api/session`                   | `read`    | This session: `{ id, label, scopes, issuedAt, expiresAt }`                                                                 |
| `DELETE /api/session`                | `read`    | Sign out, idempotent, 204                                                                                                  |
| `GET /api/sessions`                  | `operate` | `{ sessions, self }`                                                                                                       |
| `DELETE /api/sessions/:id`           | `operate` | 204; `409 { error: "revoke-self" }` for your own                                                                           |
| `POST /api/config-set`               | `operate` | `{ receipt }` for `{ id?, path, value, fingerprint }`; a refusal is still 200                                              |
| `POST /api/doctor-run`               | `operate` | `{ outcome: "started" \| "joined" \| "refused", detail? }`                                                                 |
| `POST /api/secrets`                  | `operate` | `{ outcome, tenant, key, editId?, detail }` for `{ tenant, key, value \| null }`                                           |
| `GET /api/logs`                      | `read`    | Server-sent events: a `backlog` event `{ lines }`, then one `line` event `{ line }` per line printed, a comment every 25 s |
| `GET /api/history`                   | `read`    | One `HistoryPage` for the query string's `cell`, `kind`, `outcome`, `provider`, `model`, `since`, `before`, `limit`        |
| `POST /api/fleet/stop`               | `operate` | `{ outcome: "stopped" \| "unchanged" \| "refused", detail? }`                                                              |
| `POST /api/fleet/start`              | `operate` | `{ outcome: "started" \| "unchanged" \| "refused", detail? }`                                                              |
| `POST /api/observe`                  | `operate` | `{ outcome: "started" \| "refused", detail, tenant?, runningSince? }` for `{ tenant?, lookback? }`                         |
| `POST /api/wake`                     | `operate` | `{ outcome: "woken" \| "noop" \| "refused", targets, detail? }` for `{ tenant?, pipeline? }`; `refused` is 400             |
| `GET /api/paused`                    | `read`    | `{ paused }`: every unit waiting for an answer, oldest question first                                                      |
| `POST /api/paused/:id/answer`        | `operate` | `{ outcome, questionId, detail, tenant?, pipeline?, winner?, wake? }` for `{ text }`                                       |
| `POST /api/paused/:id/cancel`        | `operate` | The same shape as an answer, for an empty body                                                                             |

The descriptor's `mcp` is the path the deployment serves MCP at, `/mcp`. A
deployment from before it has no such field.
The pair body is
`{ code, client: { label, deviceType: "desktop" | "mobile" | "agent", os } }`.
A missing, malformed, unknown, revoked or expired bearer is
`401 { error: "unauthenticated", reason: "expired" | "unknown" }` with
`WWW-Authenticate: Bearer`; the right token on the wrong scope is
`403 { error: "forbidden", needs: "operate" }`. Bodies are capped at 64 KiB.
Ten rejected pair attempts in a minute put every attempt on 429 for a minute.
Sixteen streams may be open at once; the seventeenth gets 503. No body carries
`by`; the deployment stamps it from the session, as the Tailscale login when
Serve supplied one and `device:<label>` otherwise.

`protocol` is the integer that moves only for a change an older client would
misread. A client that finds a newer one than it knows stops and says so. A new
route does not move it. `POST /api/observe`, `POST /api/wake` and the
`/api/paused` routes came later than the rest, and a deployment from before
any of them answers 404.

The `:id` in the paused routes is the question's `questionId` from
`GET /api/paused`. An answer or a cancel answers with a status for each
outcome: `answered` and `cancelled` are 200, `conflict` is 409, `not-found`
is 404, `refused` is 400 and `unavailable` is 503. A 409 on an answer means
someone answered first. When that answer was a reply on the issue or PR,
`winner` names the comment: `{ commentId, url, author, createdAt, body }`. The
deployment records that reply and wakes the pipeline anyway, so the unit
resumes with it. `unavailable` means the pipeline that owns the unit is not
running, did not answer in 30 seconds, or could not read GitHub to check for
an earlier reply. [`configuration.md`](configuration.md#answering-from-the-shell-or-a-paired-device)
says what each verb does to the issue or PR.

### The console, and what never leaves

The container keeps no logs of its own; Docker holds what it prints. A paired
device has no Docker to ask, so the bootstrapper keeps its last 2000 lines in
memory, its own and every pipeline's, and serves them off `/api/logs`. To see
its children's lines at all it pipes their output through itself, and it
writes each line on to Docker whole, so two pipelines printing at once cannot
tear each other's lines.

The bootstrapper redacts every line before it leaves. It learns the values it
has held under any key that names a secret, in the deployment env it started
with and in each tenant's `.env` and secret store as it assembles a child's
env, and replaces them wherever they turn up in a line. It also replaces the
token shapes it knows on sight: GitHub's prefixes, `sk-`, `tskey-`, Slack's,
AWS access key ids, JWTs, a `Bearer` or `Authorization` value, and a
`SOMETHING_TOKEN=value` printed outright. It leaves a git SHA alone. What the
companion shows for a local install off Docker is not redacted; whoever can
run `docker compose logs` on that machine can read it anyway.

### Stop and start

`phoebe stop` on the host takes the container down, and the listener with it,
so a device that could do that could never start it again. A device can do
what the bootstrapper itself can. `POST /api/fleet/stop` drains every pipeline
and holds the fleet down, and `/api/fleet/start` brings it back. The container
stays up, the API answers, the report keeps moving, and the agents stop
working. The hold is `state/fleet-stop.json` on the data volume, so a container
that restarts under a stop comes back stopped. The report's
`bootstrapper.stopped` says who asked and when, and is null while the fleet
runs.

## Reachability, as the companion reads it

The deployment never says whether it can be reached; the companion derives it
from its own stream:

| State          | Fact                                                       | The row                     |
| -------------- | ---------------------------------------------------------- | --------------------------- |
| `connected`    | The stream is open and something arrived in the last 60 s. | Looks like a local row.     |
| `disconnected` | The stream dropped or a request failed, under 60 s ago.    | The counts, and a spinner.  |
| `dark`         | Unheard for 60 s or more.                                  | `dark · 3 min`, error tone. |
| `blocked`      | A 401, or a descriptor that rules the pairing out.         | The reason, and pair again. |

Before every stream open the companion reads the descriptor, which is how it
tells the four endings apart: `expired` from the 401, `revoked` when the
stored id still answers, `replaced` when a different id does (a wiped data
volume, or another deployment on the name), `protocol` when the deployment is
newer than the companion. Blocked retries nothing until you act. Everything
else climbs a ladder of 3, 4, 8, 16 and 30 seconds with a little jitter, and
the network coming back, the machine waking, or the window gaining focus tries
at once. There is no polling: each attempt opens the stream, whose first event
is the latest report.

The dark alert waits five minutes, as it does for a local install, and its
detail reads "unreachable for 5 min". A deployment reachable two ways is two
rows, and counts twice on the badge while both routes can see it.

## The doctor `remote` check

One check, from whichever side you run it, with `detail` saying which:

| Vantage          | What it reads                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No block         | `unknown`: nothing listens, read locally.                                                                                                                                                                                                                         |
| In the container | The listener answers the descriptor; on the sidecar arm, LocalAPI answers on the shared socket, the node is `Running`, Serve proxies to the socket; `/run/phoebe-mint` exists and is root's; the sessions file is not tampered; the pair budget is not exhausted. |
| From the host    | The arm's overlay files exist; the running services and published ports match the arm (a sidecar left from the other arm, or a port the arm never publishes, is named); on the host arm the same Serve inspection `phoebe start` runs, reading only.              |

Where the check knows the deployment's URL, it names the MCP URL beside it. On
the sidecar arm only the check in the container knows it.

A block that will not parse fails rather than reading as "no block", so a typo
does not hide behind the behaviour it causes.

## A consumer on `deployment.startCommand`

A config with its own lifecycle commands owns its Compose argv, so add the
arm's overlay yourself:

```sh
docker compose -f container/compose.yml -f container/compose.tailscale-sidecar.yml up -d
# or, on the host arm, with the loopback port if you changed it
PHOEBE_REMOTE_PORT=7463 docker compose -f container/compose.yml -f container/compose.tailscale-host.yml up -d
```

and run `tailscale serve --bg --https=443 http://127.0.0.1:7463` on the host
arm by hand. `phoebe pair` and `phoebe sessions` refuse under such a block and
print the `docker exec` line to run instead.

## GitHub webhooks through an outbound relay

A pipeline with nothing to do waits `pollIntervalMs` before it reads GitHub
again. A `wake.githubRelay` block shortens that wait to seconds after a GitHub
event, and it opens no port to do it. GitHub posts each webhook delivery to a
relay you run, or to a Smee.io channel. The container dials the relay's
event stream over HTTPS and reads each delivery from it. The container dials
out. Nothing dials in.

The boundary is the one the rest of this page keeps. The container publishes
nothing for the relay, on any interface. Tailscale Funnel stays forbidden, for
this and for everything else. The relay runs somewhere else, and it holds
nothing Phoebe trusts:

- The relay never needs the webhook secret. Phoebe checks each delivery's
  `X-Hub-Signature-256` against the secret in its own `.env`, with an HMAC
  SHA-256 compared in constant time. A delivery with no signature, or a wrong
  one, is dropped and counted.
- A delivery that verifies is read for two values: the `X-GitHub-Event` header
  and `repository.full_name`. The rest of the payload is discarded. A wake
  carries no work, so the woken pass reads GitHub itself, the same way a timed
  pass does.
- A relay that drops, delays or replays deliveries can cost a wake or cause an
  extra one. It cannot hand a pipeline work.
- The relay sees every payload GitHub sends. A public Smee.io channel lets
  anyone holding its URL read them too, so for a private repository run your
  own relay.

### Setting it up

1. Add the block to the root `phoebe.config.ts`:

   ```ts
   wake: { githubRelay: {} },
   ```

2. Put the stream URL and the webhook secret in the root `.env`. The URL must
   be `https://`. Neither value goes in config, and neither reaches an engine
   or an agent.

   ```sh
   PHOEBE_WEBHOOK_RELAY_URL=https://phoebe-relay.example.workers.dev/events/<stream token>
   PHOEBE_WEBHOOK_SECRET=<the secret set on the GitHub webhook>
   ```

   `urlEnv` and `secretEnv` in the block name other variables instead. The
   scaffolded `container/compose.yml` forwards the two default names. A custom
   name needs its own line under `environment:` there.

3. On each repository, add a webhook that points at the relay's receiving URL.
   Set the content type to `application/json`, set the secret, and send the
   events below.

4. `phoebe stop`, then `phoebe start`. The block is read at boot.

### Which pipelines an event wakes

The event wakes every running pipeline on the delivery's repository that
schedules a kind the event concerns:

| `X-GitHub-Event`                                     | Built-in kinds it wakes          |
| ---------------------------------------------------- | -------------------------------- |
| `issues`                                             | `issues`, `research`             |
| `issue_comment`                                      | `issues`, `research`, `reviews`  |
| `pull_request`                                       | `conflicts`, `checks`, `reviews` |
| `pull_request_review`, `pull_request_review_comment` | `reviews`                        |
| `check_suite`, `workflow_run`                        | `checks`                         |

The kinds Phoebe ships beside the built-ins name their own events:

| Kind                                                                                                             | Events that wake it       |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `dependencies`, `plan`                                                                                           | `issues`, `issue_comment` |
| `bench`                                                                                                          | `pull_request`            |
| `sentry`, `dependency-updates`, `dependency-security`, `skill-updates`, `doc-updates`, `flaky-tests`, `observer` | none                      |

A kind that no event wakes keeps to its `pollIntervalMs`. Your own custom kind
names its events in [`wakeEvents`](work-kinds.md#which-events-wake-a-kind-wakeevents),
and wakes on every verified event for its repository until it does. A pipeline
wakes on an event that any of its kinds names.

These wakes are `webhook` wakes, so `wake.debounceMs` and `wake.minIntervalMs`
pace them ([`configuration.md`](configuration.md#wake-pacing-wake)). A burst of
events for one pipeline makes one wake.

### When the stream drops

The relay client redials after 1 s, then 2 s, 4 s and so on, up to 60 s
between attempts. A good connection resets the delay. A stream that sends
nothing, not even a keepalive, for 120 s counts as dropped. Nothing waits on
the relay: every pipeline keeps its `pollIntervalMs` cycle whether the stream
is up or down.

### The doctor `wake` check

With a `wake.githubRelay` block, `phoebe doctor` adds a `wake` check. It fails
when the URL or the secret is missing, or the URL is not `https://`. It reads
the stream's state as the running bootstrapper last recorded it: connected
since when, or down since when, why, and when it dials next. It warns on any
rejected delivery and gives the count and the time of the last one. A rejected
delivery usually means the webhook's secret and the `.env` secret differ. The
check prints the relay's host and never its path or the secret. With no block
there is no `wake` check.

### A reference relay on Cloudflare Workers

This Worker takes GitHub's POST on `/github` and passes the exact bytes on, as
`{ headers, rawBodyBase64 }`, to every stream open on `/events/<STREAM_TOKEN>`.
`STREAM_TOKEN` is a Worker secret. It makes the stream URL hard to guess,
since Phoebe sends no credential when it dials. The streams live in one Durable
Object, bound as `RELAY`, so a POST reaches every open stream. A keepalive every
30 s keeps the 120 s idle limit from closing a quiet stream.

```js
export default {
  fetch(request, env) {
    return env.RELAY.get(env.RELAY.idFromName("phoebe")).fetch(request);
  },
};

export class Relay {
  constructor(state, env) {
    this.env = env;
    this.streams = new Set();
    setInterval(() => this.send(": keepalive\n\n"), 30_000);
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/github") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      const headers = {};
      for (const name of ["x-github-event", "x-github-delivery", "x-hub-signature-256"]) {
        const value = request.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      this.send(`data: ${JSON.stringify({ headers, rawBodyBase64: btoa(binary) })}\n\n`);
      return new Response("relayed");
    }
    if (request.method === "GET" && pathname === `/events/${this.env.STREAM_TOKEN}`) {
      const { readable, writable } = new TransformStream();
      this.streams.add(writable.getWriter());
      return new Response(readable, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }
    return new Response("not found", { status: 404 });
  }

  send(text) {
    const bytes = new TextEncoder().encode(text);
    for (const writer of this.streams) {
      writer.write(bytes).catch(() => this.streams.delete(writer));
    }
  }
}
```

The GitHub webhook points at `https://<worker>/github`, and
`PHOEBE_WEBHOOK_RELAY_URL` is `https://<worker>/events/<STREAM_TOKEN>`.

Smee.io works without a Worker. Its channel URL is the stream URL and the
webhook URL both. Smee sends each delivery as parsed JSON, so Phoebe checks
the signature against `JSON.stringify(body)`. That matches the bytes GitHub
signed for ordinary payloads. A payload whose re-serialised JSON differs is
rejected and counted. The byte-exact envelope has no such case.

## Not here

Funnel, and anything else that would expose the deployment off the tailnet. A
console served by the deployment as a web page; the companion is the console.
A mobile companion, which is the next effort; it will scan the same QR and
speak the same API. Taking the container itself down or bringing it up over
the API, which only the host can do. Alerting with no client running.
