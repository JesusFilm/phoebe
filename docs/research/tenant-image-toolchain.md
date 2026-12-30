# Adding the runner and the agent CLIs to a tenant's own image

Research for [#1274](https://github.com/JesusFilm/phoebe/issues/1274), read and run on 2026-12-29.
It covers how to put a small Node process and the pinned provider CLIs on top of an image that a
tenant's own Dockerfile built, and what each part needs from that image.

Each claim is marked **observed** (run here), **read** (taken from a binary's headers or from
source code) or **documented** (a vendor says so). A claim marked **inferred** follows from the
others and was not tested.

## Verdict

1. **Build on top, with Compose's `service:` context.** The tenant's image is one Compose service
   and Phoebe's is a second one that starts from it. Require Compose 5.6.0. The feature dates from
   2.33.0, but several fixes came later, and the last one lets the tenant's service stay switched off.
2. **Only copy files in.** Put everything under `/opt/phoebe` with `COPY`, and use no `RUN` step.
   The build then needs no shell, package manager, network or root user from the tenant's image.
3. **Carry Phoebe's own Node and the glibc files it needs.** A copy set up this way ran on all eight
   base images tried, Alpine and distroless among them, and the tenant's `node` did not change.
4. **Alpine works for six of the seven CLIs. Cursor does not run there** without hiding one of the
   tenant's files. Antigravity runs on Alpine only with the glibc copy, and Google does not support it.
5. **Git, `bash` and CA certificates have to come from somewhere.** Most plain base images lack git,
   and many lack certificates. Codex cannot connect without certificates.
6. **A shared volume avoids the second build, but it goes stale.** Docker fills a named volume only
   while it is empty, so a new CLI version does not reach it.

## What was and was not tested

This machine has no Docker. The base images were downloaded from their registries, unpacked, and
entered with [`proot`](https://proot-me.github.io/), which changes the root directory a program sees
without a container. That shows whether a binary finds its loader and libraries. It does not test
Compose, a build, a volume, `USER` or an entrypoint.

- **No image was built and Docker Compose was not run.** Section 1 rests on documentation and source,
  apart from one dry run of podman-compose.
- **Every run was x86-64.** The arm64 claims come from the binaries' headers.
- **"Runs" means `--version` printed the pinned version**, unless a line says more.
- No CLI had a working key. Claude, OpenCode and Codex were also sent one prompt with an invented key.
- The CLI versions are the ones pinned in
  [`templates/container/Dockerfile`](../../templates/container/Dockerfile). The Cursor, Antigravity
  and Grok downloads matched the digests there for both architectures.

## 1. Starting from the image another build produced

| Way                                          | Lowest version               | Orders the builds             |
| -------------------------------------------- | ---------------------------- | ----------------------------- |
| `additional_contexts` with `service:<name>`  | Compose 2.33.0. Use 5.6.0    | Yes                           |
| `additional_contexts` with `docker-image://` | Compose 2.17.0, Buildx 0.8.0 | No                            |
| `depends_on`                                 | Any                          | Only with the classic builder |
| `ARG` before `FROM`                          | Any                          | No                            |
| `docker buildx bake` with `target:<name>`    | Buildx 0.8.0                 | Yes                           |

**`service:` is the way Compose documents for this.** Compose builds images in parallel and does not
read Dockerfiles, so it cannot see that one image starts from another. The
[dependent images guide](https://docs.docker.com/compose/how-tos/dependent-images/) says to declare
it as an extra build context (documented):

```yaml
services:
  tenant-base:
    profiles: [build-only]
    build:
      context: ../tenant
  tenant:
    build:
      context: .
      dockerfile: tenant.Dockerfile
      additional_contexts:
        tenant-base: "service:tenant-base"
```

`FROM tenant-base` in `tenant.Dockerfile` then means that service's image. Docker Compose has not run
this file.

The versions that matter, read from the tags that contain each commit in
[docker/compose](https://github.com/docker/compose):

| Compose | Change                                                                                                                 |
| ------- | ---------------------------------------------------------------------------------------------------------------------- |
| 2.17.0  | `additional_contexts`                                                                                                  |
| 2.33.0  | The `service:` form (`5e2abb6c`)                                                                                       |
| 2.34.0  | `service:` fixed for the built-in builder of the time (`e38b729a`)                                                     |
| 2.36.0  | Building one service also builds the service it starts from (`fc8c56b4`). 2.36.2 does it for `up --build` (`a2d7548c`) |
| 2.37.0  | Bake becomes the default builder ([release notes](https://github.com/docker/compose/releases/tag/v2.37.0))             |
| 2.37.1  | Chains of more than one `service:` (`1d34661e`)                                                                        |
| 5.0.0   | The built-in builder is gone ([release notes](https://github.com/docker/compose/releases/tag/v5.0.0))                  |
| 5.6.0   | The base service may sit in an inactive profile (`26c994d4`)                                                           |

The last row matters because the tenant's plain image should be built and never started. Before that
fix, a Compose release with the check refused to load the project, and `up` failed with it.

**Current Compose needs Buildx 0.17.0 or later** (read, `internal/build/bake.go` at 5.8.1). Without the
Buildx plugin, or with `DOCKER_BUILDKIT=0`, it falls back to the classic builder, which stops with
"the classic builder doesn't support additional contexts" (read, `internal/build/classic.go`).

**`depends_on` orders containers, not builds.** The
[startup order page](https://docs.docker.com/compose/how-tos/startup-order/) promises only the order
containers start and stop in. Compose's Bake code never reads it. The classic builder does follow it.

**A build argument in `FROM` names an image and nothing more.**
[The Dockerfile reference](https://docs.docker.com/reference/dockerfile/#understand-how-arg-and-from-interact)
allows `ARG BASE` followed by `FROM ${BASE}`. The image must already exist, so `phoebe start` would
have to run two builds in order. It also has to be somewhere the builder can read. Only the `docker`
driver [loads its results into the local image store](https://docs.docker.com/build/builders/drivers/#loading-to-local-image-store)
by default. This is the fallback for a tenant who names a ready-made image and has no Dockerfile.

**Bake does the same as `service:`.** Compose turns `service:x` into Bake's
[`target:x`](https://docs.docker.com/build/bake/contexts/#using-a-target-as-a-build-context) (read). A
separate Bake file would only add a second description of the same builds.

### Where it works

| Host                                 | `service:` contexts                                                                                                                                                                                              |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker Desktop                       | Yes. [4.39.0](https://docs.docker.com/desktop/release-notes/) ships Compose 2.33.1 and Buildx 0.21.1. 4.95.0 ships Compose 5.6.0, which has the profile fix (documented)                                         |
| Rootless Docker                      | Nothing rules it out. [Its limitations](https://docs.docker.com/engine/security/rootless/troubleshoot/#known-limitations) do not mention builds or Compose, and both are client plugins (inferred)               |
| `podman compose` with podman-compose | Only with the base service's profile active. 1.6.0 is the first version that rewrites `service:x` to the built image's name and orders the builds (read, `09c0bb5` and its changelogs). See below                |
| `podman compose` with docker-compose | Expect it to fail. Buildx's `docker` driver dials BuildKit at `/grpc` on the daemon. Podman 5.8.6 has no such route, and the gRPC service in 6.0.0 and 6.1.0 offers one method that does nothing (read). Not run |

**podman-compose 1.6.0 cannot load the example above with `build-only` inactive.** It drops
`tenant-base` with the other inactive services, then looks it up to resolve `service:tenant-base`.
A dry run of `build` and `up` stopped with `KeyError: 'tenant-base'`. With `--profile build-only` the
file loaded (observed, no Podman installed). An active profile also puts the base service in a plain
`up`, so a Podman setup needs another way to keep it from starting (inferred).

`podman compose` is a wrapper that runs one of those two programs, and
[it prefers docker-compose](https://docs.podman.io/en/latest/markdown/podman-compose.1.html) when both
are installed. A Podman user would set `PODMAN_COMPOSE_PROVIDER` to podman-compose.

## 2. What each provider CLI needs

Six of the seven publish native Linux builds, for x64 and arm64 only. Pi is a script that Node runs. "glibc" is the newest
symbol version the main binary asks for, so it is the oldest glibc that can run it.

| CLI               | C library                            | Other libraries                                                  | Alpine 3.25                                                                    |
| ----------------- | ------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Claude 2.1.358    | glibc 2.26, or a separate musl build | None                                                             | Runs, musl build. [Supported from 3.19](https://code.claude.com/docs/en/setup) |
| Codex 0.172.0     | None, static                         | None for `codex`. Its arm64 `rg` needs glibc 2.18 and `libgcc_s` | Runs. On arm64 its bundled `rg` should not (read)                              |
| Cursor 2026.11.22 | glibc 2.28                           | `libstdc++`, `libgcc_s`, `libz`, and `bash` for its start script | Does not run                                                                   |
| Pi 1.12.0         | Whatever its Node needs              | Node 22.19 or later                                              | Runs on Alpine's `nodejs` package                                              |
| OpenCode 1.19.6   | glibc 2.17, or a separate musl build | The musl build needs `libstdc++`                                 | Runs, musl build, after `apk add libstdc++`                                    |
| Antigravity 1.6.4 | glibc 2.26                           | None                                                             | Does not run as shipped                                                        |
| Grok 1.0.121      | None, static                         | None                                                             | Runs                                                                           |

The library columns are read from the binaries. The Alpine column was observed on x64.

- **npm picks the musl builds by itself.** `npm install -g` inside Alpine installed working copies of
  Claude, Codex, Pi and OpenCode (observed). Copying `node_modules` from a Debian stage into Alpine
  brings the glibc builds, which fail with "No such file or directory".
- **Alpine's `gcompat` package does not help.** With it installed, the glibc builds of Claude, OpenCode
  and Cursor's Node stopped with "Not a valid dynamic program", and Antigravity stopped on a
  missing symbol (observed).
- **Google rejects musl on purpose.** Its installer exits with "musl libc (e.g., Alpine Linux) is not
  supported" (read, `https://antigravity.google/cli/install.sh`).
- **Cursor ships no musl copy of a module it loads at start.** It decides by looking for the word
  `musl` in `/usr/bin/ldd`, so on Alpine it asks for a file that is not in the package, even when glibc is
  present (observed).
- **Amazon Linux 2 is too old for Cursor.** It has glibc 2.26. The other glibc builds ran there.
- **Emulated x64 is a risk for Claude.** Its npm installer says the x64 build needs AVX, which Rosetta 2
  does not emulate. A tenant who sets `platform: linux/amd64` on an Apple Silicon Mac may hit this
  (read, not tested).

On Debian 12, Ubuntu 20.04 and 24.04, `python:3.13-slim`, `node:20-slim` and UBI 9 minimal, all six
native CLIs ran as shipped (observed). Pi depends on Node, which is the next section.

## 3. Phoebe's own Node beside the tenant's

**It works if Phoebe's Node is never on `PATH`.** With Node 26.15.1 at `/opt/phoebe/node/bin/node` in the
`node:20-slim` and `node:20-alpine` images, the private Node started, and a shell it launched still
found the tenant's `/usr/local/bin/node`, version 20.20.2 (observed).

Three things would break that:

- **Installing with `npm install -g`.** It writes into the prefix of whichever npm runs. Use Phoebe's
  npm in a stage of its own and copy the result.
- **The `#!/usr/bin/env node` line** at the top of `pi` and `codex`. It picks the tenant's Node. Pi on
  `node:20-slim` failed at start because that Node lacks a function it imports (observed).
- **Setting `LD_LIBRARY_PATH`** to find private libraries. The tenant's commands would inherit it.

**The runner has to start every CLI by absolute path.** The drivers name a bare command, and the
tenant's `PATH` has nothing from `/opt/phoebe` on it. The runner should map each name to a file there
and leave `PATH` as the tenant set it (inferred, not built):

| Provider    | Command today | What the runner starts from `/opt/phoebe`       |
| ----------- | ------------- | ----------------------------------------------- |
| Claude      | `claude`      | The native binary                               |
| Cursor      | `agent`       | The `cursor-agent` start script                 |
| Codex       | `codex`       | The native binary, which ran directly           |
| Pi          | `pi`          | `/opt/phoebe/node/bin/node`, then Pi's `cli.js` |
| OpenCode    | `opencode`    | The native binary                               |
| Antigravity | `agy`         | The native binary                               |
| Grok        | `grok`        | The native binary                               |

The same mapping has to cover `opencode export`, which the engine also spawns by name.

**The official Node 26 build does not run on most base images.** It needs `libatomic.so.1`, which the
plain Debian, Ubuntu, Python, `node:20-slim`, UBI 9 and Amazon Linux 2 images all lack
(observed). The `node:26` images install it. Node 24.24.0 does not need it (read). Both need glibc 2.28.
Phoebe's own `engines` field asks for Node 24 or later.

For musl, nodejs.org publishes an x64 build. The arm64 one is only on
[unofficial-builds.nodejs.org](https://unofficial-builds.nodejs.org/download/release/v26.15.1/), and
[Node's platform list](https://github.com/nodejs/node/blob/v26.15.1/BUILDING.md#platform-list) covers musl
on x64 only.

**Carrying glibc removes these limits.** The test copied 14 library files (5.5 MB) from Debian 12 to
`/opt/phoebe/lib` and used `patchelf` to point the binaries at them. The rest of the image keeps its
own C library.

| Patched binary   | Ran on                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| Node 26.15.1     | Debian 12, UBI 9, Amazon Linux 2, Alpine, distroless, BusyBox, `node:20-slim`, `node:20-alpine` |
| Antigravity      | The same eight                                                                                  |
| Claude, OpenCode | Alpine, the only one tried                                                                      |
| Cursor           | Debian 12, UBI 9, Amazon Linux 2, `node:20-slim`                                                |

The patched Node also fetched an HTTPS page from inside Alpine, so name lookup works. Cursor ran on
Alpine only with `/usr/bin/ldd` replaced by a file that does not mention musl. That changes a tenant's file, so
Phoebe should refuse Cursor on musl instead.

The cost is that Phoebe then ships modified vendor binaries and a glibc that it has to keep patched.

## 4. What the base image provides

Observed in the unpacked images. Every one of them runs as root and has `/etc/passwd`.

| Image                      | Shell        | git | CA certificates | Package manager | uid 1000 | Entrypoint             |
| -------------------------- | ------------ | --- | --------------- | --------------- | -------- | ---------------------- |
| `debian:bookworm-slim`     | `sh`, `bash` | No  | No              | `apt-get`       | Free     | None                   |
| `ubuntu:24.04`             | `sh`, `bash` | No  | No              | `apt-get`       | `ubuntu` | None                   |
| `ubuntu:20.04`             | `sh`, `bash` | No  | No              | `apt-get`       | Free     | None                   |
| `python:3.13-slim`         | `sh`, `bash` | No  | Yes             | `apt-get`       | Free     | None                   |
| `node:20-slim`             | `sh`, `bash` | No  | No              | `apt-get`       | `node`   | `docker-entrypoint.sh` |
| `node:20-alpine`           | `sh`         | No  | Yes             | `apk`           | `node`   | `docker-entrypoint.sh` |
| `golang:1.25-alpine`       | `sh`         | No  | Yes             | `apk`           | Free     | None                   |
| UBI 9 minimal              | `sh`, `bash` | No  | Yes             | `microdnf`      | Free     | None                   |
| `amazonlinux:2`            | `sh`, `bash` | No  | Yes             | `yum`           | Free     | None                   |
| Dev Containers `bookworm`  | `sh`, `bash` | Yes | Yes             | `apt-get`       | `vscode` | None                   |
| Distroless `base-debian12` | None         | No  | Yes             | None            | Free     | None                   |

A tenant's Dockerfile adds to these, so its image may have more.

- **Shell.** A `RUN` line needs one. `COPY` does not. At run time a prompt's shell blocks use `/bin/sh`
  (`src/prompt-shell.ts`), Cursor needs `bash`, and
  [Claude Code asks for `bash` or `zsh`](https://code.claude.com/docs/en/setup). Distroless
  cannot be a tenant image.
- **git.** The agent commits inside the tenant's container, so git is required. Phoebe should check for
  it and ask the tenant to add it, since installing it needs the right package manager.
- **CA certificates.** With an invented key and no certificates, Codex kept reconnecting until it was
  stopped after 40 seconds. With them it got a 401 at once. Claude and OpenCode reached their
  vendors either way, and Node 24 fetched an HTTPS page either way (observed). Grok, Antigravity, Cursor
  and Pi were not settled. git over HTTPS needs certificates too.
- **User database.** `USER` and `COPY --chown` accept bare numbers, and
  [numbers need no lookup](https://docs.docker.com/reference/dockerfile/#copy---chown) in
  `/etc/passwd`. A process whose uid has no entry still has trouble: Node's `os.userInfo()` threw (observed).
  Phoebe should therefore add a `passwd` entry or use one that exists. The engine's files belong to
  uid 10001, which none of these images uses.
- **`USER`.** It carries over, and [`RUN` and the entrypoint use it](https://docs.docker.com/reference/dockerfile/#user).
  A tenant image that ends in `USER app` makes a later `RUN` fail to write to `/opt`. Phoebe's file must set
  `USER` itself, and choose which user the runner has.
- **`ENTRYPOINT` and `CMD`.** Both carry over. Setting `ENTRYPOINT`
  [clears an inherited `CMD`](https://docs.docker.com/reference/dockerfile/#understand-how-cmd-and-entrypoint-interact).
  Phoebe has to replace the entrypoint, so any setup the tenant's script did is skipped. The spec must say so.
- **`WORKDIR`.** It carries over. The runner passes a directory for every command, so it should set its own.
- **`PATH` and other `ENV`.** They carry over, and they should: they are how the tenant's tools are found.
  The engine's `buildAgentEnv` forwards its own `PATH` today (`src/agent-env.ts`). In this design the
  runner has to supply the tenant's `PATH` instead.
- **`ONBUILD`, `VOLUME` and `HEALTHCHECK`.** All three carry over.
  [`ONBUILD` steps](https://docs.docker.com/reference/dockerfile/#onbuild) run at the start of Phoebe's build. A tenant's
  health check would test an app that is not running, so Phoebe should set its own.
  [`FROM --reset`](https://docs.docker.com/reference/dockerfile/#from---reset) can clear each of these,
  but it is still in the `labs` syntax.
- **An init process.** Compose's
  [`init: true`](https://docs.docker.com/reference/compose-file/container-spec/#init) supplies one, so the image does not need `tini`.

### The shape this points to

Not built. The `phoebe-tools` image holds the pinned files and is the same for every tenant.

```dockerfile
FROM tenant-base
USER 0:0
COPY --link --from=phoebe-tools /opt/phoebe /opt/phoebe
COPY --link --from=phoebe-tools /.phoebe-container /.phoebe-container
HEALTHCHECK NONE
USER 10001:10001
WORKDIR /
ENTRYPOINT ["/opt/phoebe/node/bin/node", "/opt/phoebe/runner/main.js"]
```

[`COPY --link`](https://docs.docker.com/reference/dockerfile/#copy---link) puts the files in a layer that does not
depend on the one below, so a tenant's rebuild can reuse it. Size makes that worth having. The unpacked
packages are 539 MB for Cursor, 429 MB for Codex, 361 MB for Antigravity, 312 MB for Claude, 229 MB for
Grok, 206 MB for OpenCode and 171 MB for Pi. Node adds 150 MB. Ship only the providers the tenant uses.

The binaries' `0711` mode comes along only if the `phoebe-tools` image sets it.

## 5. Avoiding a build on top

| Way                                 | Needs                                                                                                                                                                                                                            | What stops working                                                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Named volume filled from an image   | A service from `phoebe-tools` that mounts the volume at `/opt/phoebe` before the tenant's service does                                                                                                                           | Updates. Docker [copies files in only while the volume is empty](https://docs.docker.com/engine/storage/volumes/#mounting-a-volume-over-existing-data) |
| Volume filled by a `pre_start` step | [Compose 5.3.0](https://docs.docker.com/compose/how-tos/init-containers/)                                                                                                                                                        | A changed step reruns, so a pinned image tag would trigger the copy (inferred). A running agent may still be using the files being replaced            |
| Image mount, `type: image`          | The [containerd image store](https://docs.docker.com/engine/storage/image-mounts/), and the image already present. [Compose 2.35.0](https://docs.docker.com/reference/compose-file/container-spec/#volumes) for a path inside it | Hosts on the older storage drivers. The mount is read-only, which suits Phoebe                                                                         |
| Bind mount from the host            | The files unpacked on the host                                                                                                                                                                                                   | macOS and Windows hosts need a Linux copy. The host can change the files                                                                               |

All four share these limits:

- **The binaries still use the tenant's loader and libraries.** Docker's image mount page gives a glibc
  binary on Alpine as its example of what fails. The private glibc in section 3 is what would make a
  mount work on any base.
- **A mount cannot install anything.** git, `bash`, certificates and a `passwd` entry must already
  be in the tenant's image.
- **`USER`, `ENTRYPOINT`, `WORKDIR` and `HEALTHCHECK` move to the Compose file.** Compose can override each one.
- **`/.phoebe-container` has to be mounted as well.** The engine refuses to run a unit without it
  (`src/execution-gate.ts`).
- **The image no longer records which CLI versions a tenant runs.**

The image mount is the best of these. It has no copy to go stale, and one image serves
every tenant. It is worth revisiting once Phoebe can require the containerd image store.

## Questions this leaves for the map

- Whether Phoebe ships patched binaries with a private glibc, or requires a glibc base and `libatomic` and
  refuses Alpine for Cursor and Antigravity.
- Which user the runner has: uid 10001, which owns the shared worktrees, or the tenant's own user.
- What Phoebe does about setup work in a tenant's entrypoint.
- Whether Podman is supported through podman-compose, since docker-compose on Podman is expected to fail.
- An actual build is still needed under Docker Engine, Docker Desktop and rootless Docker, on both architectures.
