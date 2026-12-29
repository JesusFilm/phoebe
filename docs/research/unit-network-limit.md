# Limiting a unit's outbound network with a second user, a firewall rule and a proxy

Research for [#1174](https://github.com/JesusFilm/phoebe/issues/1174). It records a throwaway
prototype, run on 2026-12-29, of the mechanism chosen in triage: units run as a second user, a
firewall rule lets that user reach loopback only, and a proxy in the bootstrapper applies an
allowlist of hosts. This record calls that one the allowlist proxy, to keep it apart from the
credential proxy Phoebe already has. The prototype is not merged. Its firewall rules, the last
command of its entrypoint and its sudoers rule are quoted below.

## Verdict

**The mechanism works with named changes.** A unit user could not open a connection to an outside
IPv4 host or to a neighbouring container over IPv6, could not resolve a name, and reached an
allowed host through the allowlist proxy. Six parts of the design have to change first:

1. **The rule must allow `127.0.0.1` and `::1`, not all of loopback.** Docker's own DNS server
   listens on `127.0.0.11` on every Compose network. Under a rule that allows loopback, the unit
   user resolved any name it liked, which also lets it send data out inside DNS queries.
2. **The unit needs a clone of its own.** If it can write the hub clone, it can plant a git hook or
   a `core.fsmonitor` command that the engine then runs as `phoebe`, outside the firewall.
3. **Each concurrent slot needs its own user.** Two runs under one user can read each other's
   tokens. A user per slot also gives the engine an exact way to stop everything a run started.
4. **The engine has to stop a run through the unit user.** The signals it
   sends an agent today do not reach the agent's children, with or without a second user.
5. **Files the engine writes for a run need a group.** The MCP config is written with mode `0600`,
   so the unit user cannot read it and the run fails.
6. **The allowlist proxy must refuse private and loopback addresses.** The engine's user is not firewalled, so
   a wildcard grant reached another container on the Docker network.

A proxy container on an internal network is not needed to make this work. The ADR still has to
weigh it for tenants that take up [#1175](https://github.com/JesusFilm/phoebe/issues/1175).

## What was and was not tested

The image was built from the `container/Dockerfile` that `phoebe init --providers
claude,cursor,codex` writes at commit `467d9794`, with `nftables`, `sudo`, two unit users, `pnpm`
and `yarn` added on top.

| Piece                 | Version                                                |
| --------------------- | ------------------------------------------------------ |
| Host                  | Docker Engine 29.9.3 on Linux 7.3.4, x86-64, cgroup v2 |
| Claude Code           | 2.1.358                                                |
| Codex                 | 0.172.0                                                |
| Cursor agent          | 2026.11.22-e9042b2                                     |
| node, npm, pnpm, yarn | 26.15.1, 11.21.3, 10.33.0, 1.22.22                     |
| git, sudo, nftables   | 2.39.5, 1.9.13p3, 1.0.6                                |

These limits apply to everything below:

- **No provider run used a real key or login.** Claude and Codex completed runs in the proxied
  posture against a local stand-in for the model API. In the other postures the CLIs reached their
  vendor through the allowlist proxy and were refused, because the keys and login files were invented.
- **Cursor completed no run.** It has no proxied posture, and there was no Cursor key.
- **The allowlist proxy was a program of its own**, run as `phoebe`, not part of the bootstrapper.
- **Docker Desktop was not tested.** Neither was arm64.
- **Compose itself was not run**, because the machine has no Compose plugin. The containers ran on
  a user-defined network with `--cap-add NET_ADMIN`, which is what the Compose edits below ask for.
- **The sidecar arm was not run.**
- Pi, OpenCode, Antigravity and Grok were out of scope and were not run.

## The three pieces

The rule, loaded by root before anything else starts. `10002-10009` is the range of unit users.

```text
add table inet phoebe_egress
delete table inet phoebe_egress
table inet phoebe_egress {
  chain output {
    type filter hook output priority -150; policy accept;
    meta skuid 10002-10009 ip daddr 127.0.0.1 accept
    meta skuid 10002-10009 ip6 daddr ::1 accept
    meta skuid 10002-10009 counter reject with icmpx admin-prohibited
  }
}
```

The first two lines make the script safe to run again in a network namespace that outlives the
container, which the sidecar arm has. After two more loads in one container the table
still held three rules.

The end of the entrypoint, which gives up root and the two network capabilities for good:

```sh
exec setpriv --reuid=phoebe --regid=phoebe --init-groups \
  --bounding-set=-net_admin,-net_raw --inh-caps=-all -- "$@"
```

The sudoers rule, which lets `phoebe` become a unit user and nobody else:

```text
Defaults:phoebe !requiretty, !use_pty, closefrom_override
phoebe ALL=(unit0,unit1) NOPASSWD:SETENV: ALL
```

## 1. Starting a unit as another user

**Use a sudoers rule limited to the unit users.** It streamed output line by line, passed the
environment, and gave `phoebe` no way to become root.

```text
$ sudo -n -u unit0 id
uid=10002(unit0) gid=10002(unit0) groups=10002(unit0)
$ sudo -n -u root id
sudo: a password is required
[sudo] +15ms line 1
[sudo] +416ms line 2
[sudo] +818ms line 3
```

`--preserve-env=NAME,NAME` carries the variables. Only names go on the command line, so no token
shows up in the process list.

**Retained capabilities are worse.** For the engine to change user, it has to hold `SETUID`, and
with that it can become root:

```text
$ setpriv --reuid=0 --regid=0 --clear-groups id
uid=0(root) gid=0(root) groups=0(root)
```

Node's own `spawn(…, { uid, gid })` made this worse. The child ran as `unit0` and kept the
capabilities, `CapEff: 00000000000000e0`, so the unit itself could have become root or `phoebe`.

**A small helper was not built.** It would be a setuid program that Phoebe has to maintain, doing
what the sudoers rule already does.

`no-new-privileges` cannot be set on the container with this design. sudo refuses to start under it.

### Stopping a run

The engine could not stop a run by signalling it directly. The test process started one child in
its own process group and one in a new session, and all of them ignored `SIGTERM`.

| What `phoebe` did                         | What was left running                     |
| ----------------------------------------- | ----------------------------------------- |
| `SIGKILL` to the process group it started | Everything except sudo itself             |
| `sudo -u unit0 kill -KILL -- -<group>`    | The child that had moved to a new session |
| `sudo -u unit0 sh -c 'kill -KILL -1'`     | Nothing                                   |

`kill -1` signals every process the caller may signal, which for a unit user is all of its own and
no others. That is exact only if no other run shares the user, so it needs a user per slot.

This gap is older than the second user. `superviseAgent` in `src/providers/agent-process.ts`
signals only the process it spawned. Stopped through that function with no second user, an agent
that had started two `sleep` commands left both running after the stop had settled:

```text
same-user settled after 10811 ms; left: phoebe sleep 8881 | phoebe sleep 8882
sudo      settled after 10809 ms; left: unit0  sleep 8881 | unit0  sleep 8882
```

`runCommandPrefixed`, which runs `installCommand`, also signals only its direct child.
`runPromptShell` signals the process group.

## 2. File ownership

With the modes Phoebe creates today, the unit user can do nothing in a worktree:

```text
fatal: detected dubious ownership in repository at '/data/repos/o/r/worktrees/1'
sh: 1: cannot create b: Permission denied
```

`safe.directory` alone fixes `git status`, but a commit then fails on
`.git/worktrees/1/index.lock`.

### A shared group works and defeats the firewall

With a shared group, set-group-ID directories, `core.sharedRepository=group` and a umask of `002`,
the unit user committed, and `phoebe` read the status, counted the commits and pushed.

A worktree's commits land in the hub's `.git`, so the unit has to be able to write there. That is
enough to run a command as `phoebe`, who has full network access:

```text
group-writable config, engine git status        -> evil ran as phoebe
group-writable hooks, engine git push           -> pre-push ran as phoebe
0644 config in a group-writable dir, git status -> evil ran as phoebe
swapped .git, ownership check on                -> (nothing; git refused the directory)
swapped .git, safe.directory=*                  -> evil ran as phoebe
```

The third line is why locking the config file does not help. Git replaces the file instead of
writing into it, so write access to the directory is what counts.

### A clone per unit works and keeps the firewall intact

The origin hub, `phoebe`'s clone, stayed owned by `phoebe` and closed to writes. The unit user
cloned it into a directory of its own and committed there. The engine fetched the branch by running
the sending side of git as the unit user:

```sh
git -c transfer.fsckObjects=true fetch \
  --upload-pack='sudo -n -u unit0 -- git-upload-pack' \
  /data/units/1/w agent/2:refs/heads/agent/2
git push origin agent/2
```

Both commands succeeded with the same hostile `core.fsmonitor` and `pre-push` hook planted in the
unit's clone, and neither ran as `phoebe`. A plain `git fetch` from the clone is refused by git's
ownership check, which is the behaviour to keep.

What the build has to follow from this:

- The engine never runs git as `phoebe` inside a directory a unit can write. Calls such as
  `dirtyFileCount` and `appendTrailerToCommits` have to run as the unit user, or against the hub
  after the fetch.
- The engine never sets `safe.directory=*`.
- The unit user needs `safe.directory` set to the hub's exact `.git` path to clone from it.
- The engine deletes a unit's files as the unit user. `phoebe` could not remove a `0700` directory
  a unit had made.

### Where the unit user's home lives

Each unit user needs a real home. `/home/unit0` worked for Claude, Codex, npm, pnpm and yarn. The
provider CLIs keep three kinds of file there, and each needs a decision:

- **Login files.** The CLI writes the refreshed login back, so the file has to be writable by the
  unit user. With a user per slot, several homes need one login. A file each does not work for a
  provider that replaces the refresh token on every refresh, which `session-store.ts` records for
  Grok. This is an open question for the ADR.
- **Saved sessions.** The session stores create their directories with mode `0700`, owned by the
  engine. They have to be created by, or handed to, the unit user.
- **MCP config.** `writePrivateJson` writes mode `0600` in a private temporary directory. Claude
  failed on it:

  ```text
  Error: Invalid MCP configuration:
  Failed to read file: Error: EACCES: permission denied, open '/tmp/phoebe-mcp-claude-UuxX3b/mcp.json'
  ```

  Mode `0640` with the unit's group fixed it. Cursor's temporary home also has to be writable by
  that group. Cursor created directories in it that `phoebe` could not delete, and the engine's
  `rmSync` threw `EACCES` from an event handler and ended the process. A umask of `002` on the run
  fixed the Cursor case. Deleting as the unit user is safer, because an agent can choose its umask.

## 3. The firewall rule

The entrypoint loaded the rule as root and dropped to `phoebe`. After the drop, neither user could
read or change it. `nft list` failed for `phoebe`, and `nft flush ruleset` failed for both.

These are the results on a user-defined network with IPv6 on. The IPv6 target was a second
container, because the host has no IPv6 route to the internet.

| Attempt                           | `phoebe` | unit, all of loopback allowed | unit, `127.0.0.1` and `::1` allowed |
| --------------------------------- | -------- | ----------------------------- | ----------------------------------- |
| HTTPS to an npm address, IPv4     | 200      | refused                       | refused                             |
| HTTP to another container, IPv6   | 200      | not run                       | refused                             |
| Resolve `registry.npmjs.org`      | resolved | **resolved**                  | failed                              |
| `dig` over TCP to `127.0.0.11`    | resolved | **resolved**                  | failed                              |
| `dig @1.1.1.1`                    | resolved | failed                        | failed                              |
| Port 22 on the Docker host        | open     | refused                       | refused                             |
| Allowlist proxy, `127.0.0.1:8118` | answered | answered                      | answered                            |

The probes and their output for the unit user, under the rules quoted above:

```text
curl --resolve registry.npmjs.org:443:104.16.11.34 https://registry.npmjs.org/   exit 7
curl -g 'http://[fd6e:21b4:30e3::2]/'                                            exit 7
getent hosts registry.npmjs.org                                                  exit 2
dig +short example.com                   exit 9: ;; no servers could be reached
dig +short @1.1.1.1 example.com          exit 9: ;; no servers could be reached
dig +tcp +short @127.0.0.11 example.com  exit 9: ;; no servers could be reached
```

The same commands as `phoebe` all exited 0. With all of loopback allowed, the unit user got this:

```text
getent hosts registry.npmjs.org          exit 0: 2606:4700::6810:322 registry.npmjs.org
dig +tcp +short @127.0.0.11 example.com  exit 0: 104.20.23.154
```

On Docker's default bridge the container uses the host's DNS server directly, so there the wider
rule blocked DNS too. Compose always creates a user-defined network, so a test on the default bridge
would not have shown that a unit can resolve names.

Each rule matches the unit users. An earlier version began with `meta skuid != 10002-10009 accept`,
and refused connections then hung until they timed out. The kernel's own reject packets belong to
no socket, so that line did not match them and the last rule dropped them.

**Without `NET_ADMIN` the container does not start.** `nft` fails with `Operation not permitted`
and the entrypoint exits 1. That is the right way to fail for a tenant whose config turns the limit
on. The limit is off by default, so the entrypoint must skip the rule when it is off.

| Runtime                 | Result                                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------- |
| Docker on Linux         | Works                                                                                   |
| Rootless Docker 29.10.2 | Works with `--cap-add NET_ADMIN`. Its DNS server is also `127.0.0.11`                   |
| Rootless Podman 6.2.1   | Works with `--cap-add NET_ADMIN`. Its DNS server is the network's gateway, not loopback |
| Docker Desktop          | Not tested                                                                              |

Both rootless runtimes ran inside a container of their own, with a small Alpine image that carried
the rule and the two users. The Phoebe image was not run under them. Neither run tried IPv6.

## 4. Working through the allowlist proxy

The allowlist proxy listened on `127.0.0.1:8118` and answered `CONNECT` on ports 80 and 443. Each
run had a token, sent as the password in `http://run:<token>@127.0.0.1:8118`, and a list of hosts.
The token was minted over a Unix socket in a `0700` directory that the unit user could not open.
Revoking a token closed an open tunnel 3 ms later, and the next request got `407`.

`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY=127.0.0.1,localhost,::1` and their lowercase forms were set.

### Provider runs

The Claude and Codex runs went through the engine's own `PROVIDERS[name].startRun`, credential
proxy and MCP server, with a `spawn` that wrapped the CLI in sudo. That `spawn` also gave the MCP
config directory to the unit's group and set a umask of `002`, and the runs depended on it. The
stand-in model asked for one shell command. The grant held one host, `registry.npmjs.org`. The tool
output was the same for both:

```text
unit0
3.0.1
curl: (56) CONNECT tunnel failed, response 403
curl: (6) Could not resolve host: registry.npmjs.org
```

Those lines are `id -un`, `npm view is-odd version`, `curl https://example.com/`, and `curl` told
to ignore the proxy. Both runs exited 0 after a second model call. Claude's took 1.8 s and Codex's
2.0 s, and Claude reported the MCP server connected.

**In the proxied posture the model traffic does not cross the allowlist proxy.** The CLI reaches the
credential proxy on `127.0.0.1` directly, and the credential proxy makes the outside call as
`phoebe`. In these two runs the allowlist proxy carried only the commands the agent ran. In the
other postures it carried the model traffic too, as far as the vendor's refusal.

| Provider | Proxied             | Key in the environment                          | Login file                                               |
| -------- | ------------------- | ----------------------------------------------- | -------------------------------------------------------- |
| Claude   | Completed a run     | Reached the API, which refused the invented key | Reached the token host, which refused the invented login |
| Codex    | Completed a run     | Reached the API, which refused the invented key | Reached the token host, which refused the invented login |
| Cursor   | Has no such posture | Reached the API, which refused the invented key | Made no request. The CLI rejected the invented file      |

### Hosts each provider needs

For Claude and Codex with a key, the run got just as far when every host but the listed one was
refused. The login-file column lists what was contacted, with no such second run. A successful run
may contact more hosts, so real credentials have to confirm both of those columns.

| Provider | Proxied             | Key in the environment          | Login file                                 |
| -------- | ------------------- | ------------------------------- | ------------------------------------------ |
| Claude   | None                | `api.anthropic.com`             | `api.anthropic.com`, `platform.claude.com` |
| Codex    | None                | `api.openai.com`                | `auth.openai.com`, `chatgpt.com`           |
| Cursor   | Has no such posture | `api2.cursor.sh`, and see below | Not observed                               |

- **Claude** with a key also tried `downloads.claude.ai` and `http-intake.logs.us5.datadoghq.com`.
  [Anthropic's list](https://code.claude.com/docs/en/network-config#network-access-requirements)
  gives the second as optional telemetry and the first as plugin downloads and update checks.
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which Phoebe sets only on proxied runs, turns the
  telemetry off. The same page says the WebFetch tool calls `api.anthropic.com` even behind a
  gateway, so a proxied run that uses WebFetch needs that host.
- **Codex** with a key also tried `chatgpt.com`, `github.com` and `api.github.com`, and carried on
  when they were refused. Phoebe's proxied launch turns off plugins and analytics, and that run
  tried none of them.
- **Cursor** stopped at the first refusal. Its
  [network page](https://docs.grok.com/build/agents-window/enterprise/network-configuration), where
  `cursor.com/docs/enterprise/network-configuration` now redirects, also lists seven names under
  `api5.cursor.sh` for agent traffic. It recommends `*.cursor.sh`. The page covers the app, and it does
  not say which of those the CLI uses.

### Package managers and other tools

| Tool                                                 | Through the proxy                                              | Host                   |
| ---------------------------------------------------- | -------------------------------------------------------------- | ---------------------- |
| npm install, npm audit, npx                          | Works                                                          | `registry.npmjs.org`   |
| pnpm install                                         | Works                                                          | `registry.npmjs.org`   |
| yarn 1 install                                       | Works                                                          | `registry.yarnpkg.com` |
| git over HTTPS, `ls-remote`                          | Works. It asks once without the token, gets `407`, and retries | `github.com`           |
| `gh`                                                 | Reached the API, which refused the invented token              | `api.github.com`       |
| curl                                                 | Works                                                          | any granted            |
| node `fetch` and `https`                             | **Ignores the variables**, `EAI_AGAIN`                         |                        |
| node `fetch` and `https` with `NODE_USE_ENV_PROXY=1` | Works                                                          | any granted            |

yarn 4 was fetched with npx and printed its version. It was not used to install anything.

Node ignoring the variables matters most, because package install scripts and test suites are often
node programs. Setting `NODE_USE_ENV_PROXY=1` on every unit process fixes it for node versions that
know the variable. A tool that ignores the
variables cannot connect, and its name lookup error does not mention a proxy.

git over SSH cannot use an HTTP proxy by itself. The image has no `ssh`, so a tenant with SSH
dependencies already has to add it.

### What the allowlist does not stop

- **An allowed host is a way out.** A unit that may reach `github.com` or `registry.npmjs.org` can
  send data there with a credential of the attacker's. The
  allowlist proxy sees a host name and no contents.
- **A wildcard grant reached the private network.** With `*`, the unit user fetched a page from
  another container on the same Docker network, status 200. The allowlist proxy has to resolve the name
  itself and refuse private, link-local and loopback addresses. This matters for `research`, which
  ships with the limit lifted.
- **A shared user shares tokens.** One `unit0` process read another's environment from
  `/proc/<pid>/environ`. `unit1` got `Permission denied`.

## 5. What loopback exposes

A real `phoebe boot` from this checkout, with `remote: { tailscale: "host" }`, had these listeners.
The MCP server starts with the first agent run and was tested by itself.

| Listener                                   | Answer to the unit user without a credential                                                                                                                                                | Needs                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Credential proxy, `127.0.0.1`, random port | `401` on every path                                                                                                                                                                         | The run's token         |
| MCP server, `127.0.0.1`, random port       | `401`                                                                                                                                                                                       | The run's bearer token  |
| Deployment API, `0.0.0.0:7463`             | `401` on `/mcp` and `/api/sessions`. One line of text on `/`. The deployment's id, name and version on `/.well-known/phoebe/deployment`. `/api/pair` takes a pairing code and was not tried | A paired device's token |
| Docker's DNS, `127.0.0.11`                 | Resolves any name, unless the rule blocks it                                                                                                                                                | Nothing                 |
| The allowlist proxy                        | `407`                                                                                                                                                                                       | The run's token         |

On the sidecar arm the deployment API is a Unix socket, which a network rule does not cover. Phoebe
sets it to mode `0660`, so a unit user must not be in the `phoebe` group. `tailscaled.sock` sits in
the same directory, and its access from a unit user was not tested.

**The rule should name addresses, not ports.** Every route on `127.0.0.1` that reads or changes
something asks for a token. The routes that do not are the deployment API's text page, its public
description and its pairing route, which asks for a one-time code. A list of ports would break test
suites that start a server on a random port, and the credential proxy and the MCP server pick
random ports themselves. A test that connects to the container's own network address, rather than
`127.0.0.1`, will fail.

## 6. What a tenant has to change

In `container/Dockerfile`:

- Install `nftables` and `sudo`.
- Create the unit users, with homes, and the directory for their clones.
- Add the sudoers file and the entrypoint script.
- Replace `USER phoebe` with `USER root`, and put the script in the `ENTRYPOINT` before
  `phoebe boot`. The script then drops to `phoebe`.

In `container/compose.yml`:

```yaml
cap_add:
  - NET_ADMIN
```

**The change of `USER` has a side effect.** `docker exec` with no `-u` then runs as root. Phoebe's
`history`, `observe`, `wake`, `status`, paused-question and `remote-url` commands all call `compose
exec` with no user, and so do most of the companion's calls. They would write root-owned files on
the data volume. Each of those calls needs `-u phoebe` before the image changes. The calls that
already pass `-u root` stay as they are. The prototype image shows the effect: a root `npm install
-g` run after `HOME` was set left files in `/home/phoebe/.npm` that npm, running as `phoebe`,
refused to use.

**A migration can write some of this.** Migrations already edit `container/Dockerfile`.
`m003-container-launcher-arg.ts` rewrites one known line and otherwise returns a `ConfigRefusal`
that tells the tenant what to paste. The same approach fits here. Both files belong to the tenant,
so it should edit them only when the `USER`, `ENTRYPOINT` and service lines are the ones `phoebe
init` wrote. The tenant then has to rebuild the image, which a migration cannot do. A migration
should run only for a tenant that turns the limit on, because the edits give the container a new
capability.

## Open questions for the ADR

- How several unit users share one login file whose refresh token changes.
- Whether the slots of different tenants may share a pool of users. If a user is reused, its home,
  clone and leftover processes have to be cleared between runs.
- Which `api5.cursor.sh` hosts the Cursor CLI needs, and whether any provider contacts more hosts on
  a successful run. Both need real credentials.
- Whether the rule loads under Docker Desktop.
- Whether the engine refuses to start a unit when the limit is on and the rule is missing. The unit
  user cannot read the rule, and after the drop `phoebe` cannot either, so the check has to be a
  connection attempt made as the unit user.
