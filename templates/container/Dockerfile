# Phoebe runtime image — scaffolded by `phoebe init`.
#
# Consumer-owned: commit this file, tweak it as you need. Phoebe treats the
# resulting image as both orchestrator and execution environment.
#
# The image carries the *bootstrapper* (`{{CLI_BIN}}` from npm), not the engine.
# `phoebe boot` is the container's long-lived main process: it reads the mounted
# `phoebe.config.ts`, materializes the engine from the source named there
# (`engine: { source: "github", ref }` by default), execs it, and keeps
# supervising it — relaunching on a config or ref change, falling back to the
# last engine commit that ran healthily if a new one will not boot, and draining
# it gracefully on `SIGTERM`. So changing engine version is a config edit, not
# an image rebuild; this image only changes when the toolchain around it does.
#
# What ships in this image:
#   * Node.js 24 + git + GitHub CLI (`gh`) — the runtime the engine drives.
#   * A globally installed `{{CLI_BIN}}` (the bootstrapper).
#   * The CLI of each agent provider chosen at `phoebe init`, each pinned.
#   * A pinned `renovate`, which the dependency kinds run in dry-run as one of
#     their sources. It is built in the stage below.
#
# What lives on named volumes (see compose.yml):
#   * /data/repos   — All tenant data, nested per repo as
#                     /data/repos/<owner>/<repo>/{repo,worktrees,state,scratch}.
#   * /data/engine  — The shared engine checkout + crash-loop record, so a
#                     restart fetches instead of cloning.
#
# The workload runs as the unprivileged `phoebe` user, not root — see the
# privilege-drop block below for the two things that constrains.

# Renovate, for the dependency kinds' Renovate source (docs/adr/0003-…). It
# runs on the local platform in dry-run and only reads the checkout; the engine
# hands it no GitHub credential and parses the report it writes. About 460 MB.
#
# Built in its own stage because of `re2`, the regex engine Renovate wants. Its
# Node 26 prebuilt links against a newer glibc than bookworm ships, so it has
# to compile from source, which needs the compilers and Python this full image
# has and the slim one below does not. npm drops a failed `re2` silently, so
# the `test -f` turns that into a failed build. Renovate's `engines` field
# lists Node 26 only from 26.13.0. On an older Node 26 it logs an error about
# the version and would exit 1; the engine's Renovate config remaps that one
# message to a warning.
#
# Keep this at the version the engine ships with, and bump it together with the
# engine ref. The engine's report parser is tested against a report recorded
# from exactly this version, because Renovate marks both the report and the
# local platform experimental. Bumping it in this repo means recording that
# report again (kinds/dependencies/sources/renovate.test.ts says how).
FROM node:26-bookworm AS renovate-build
ARG RENOVATE_VERSION=44.264.1
RUN npm install -g --allow-scripts=re2 "renovate@${RENOVATE_VERSION}" \
 && test -f /usr/local/lib/node_modules/renovate/node_modules/re2/build/Release/re2.node

FROM node:26-bookworm-slim

# gh CLI + git + tini for signal handling; keep the layer small.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg tini \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | gpg --dearmor -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# The unprivileged user everything below the privilege drop runs as, and the
# two volume mount points, created *now* while we are still root.
#
# The ordering matters and is not cosmetic: Docker seeds a **fresh named volume
# from the image's contents at that path, ownership included**. If /data/repos
# does not exist in the image, Docker creates the mount point as root:root and
# the first `git clone` fails with EACCES. Creating and chowning them here is
# what makes the volumes writable after the drop — and because the whole
# /data/repos tree is then phoebe-owned, the engine's runtime
# `mkdir -p /data/repos/<owner>/<repo>/{repo,worktrees,state,scratch}` nests freely.
#
# (`node:24` already ships a uid-1000 `node` user. We add our own so the name
# in `ps`, in log output, and on the volumes says what it is, and so the uid is
# stable if the base image ever renumbers `node`. The uid is a literal rather
# than a build ARG because nothing needs to vary it — everything Phoebe writes
# lives on named volumes, which take their ownership from this image, not from
# any host uid. Change it here if you have a reason to.)
RUN useradd --create-home --shell /bin/bash --uid 10001 --user-group phoebe \
 && mkdir -p /data/repos /data/engine \
 && chown -R phoebe:phoebe /data

# The bootstrapper. Pinned to a named ARG so it is machine-editable: a plain
# `ARG` line is trivially and safely rewritable, overridable at build time with
# `--build-arg PHOEBE_AGENT_VERSION=x.y.z`, and visible in image metadata via
# `docker image inspect` — which answers "which launcher is in this image?"
# with no need to run the container.
#
# The engine declares the minimum launcher it needs in its own package.json
# (`phoebe.minBootstrap`); `phoebe boot` checks this on start and refuses to
# run if the launcher is too old. Bump this version together with the engine
# ref in phoebe.config.ts whenever a new engine requires a newer launcher.
#
# Installed as root into /usr/local, which `phoebe` only ever reads: at boot it
# copies itself out to PHOEBE_ENGINE_DIR (/data/engine, owned by us) before
# running anything, because Node 24 refuses to type-strip TypeScript under a
# `node_modules/` path segment.
ARG PHOEBE_AGENT_VERSION=0.16.0
RUN npm install -g {{CLI_BIN}}@${PHOEBE_AGENT_VERSION}

# Renovate from the build stage above, run by the image's own node. Like the
# bootstrapper it is root-owned under /usr/local, which `phoebe` only reads.
COPY --from=renovate-build /usr/local/lib/node_modules/renovate /usr/local/lib/node_modules/renovate
RUN ln -s ../lib/node_modules/renovate/dist/renovate.js /usr/local/bin/renovate

# Provider agent CLIs. The engine spawns the selected provider's CLI as a child
# (`claude`, `agent` for cursor, `codex`, `pi`, `opencode`, `agy` for
# antigravity, or `grok`), so the one matching your `defaultProvider` / `PHOEBE_AGENT` must
# be on PATH, or the run dies with
# `spawn <cli> ENOENT`. `phoebe init` wrote a block below for each provider you
# chose (`--providers`, or its question on a terminal) and none for the rest.
# To add one later, copy its block from the shipped template; see
# docs/configuration.md → "Adding a provider after init".
#
# The `# phoebe:provider` and `# phoebe:end-provider` lines mark each block for
# `phoebe init` and the companion, which add and remove whole blocks between
# them. Keep them if you want those tools to manage the block.
#
# Every block pins its version. An unpinned `npm install -g`, or a vendor's
# `curl … | bash` installer, bakes whatever was newest at build time into the
# image, so two builds of the same Dockerfile can differ and neither records
# which agent it got.
#
# Each lands in /usr/local, which is already on PATH for every user, so the
# agent child resolves its command after the privilege drop with no PATH edit,
# and no root-owned home directory leaks into its env (src/agent-env.ts
# forwards PATH and HOME to the agent verbatim).

# phoebe:provider claude
# Claude Code, which the "claude" provider spawns as `claude`. npm resolves the
# tarball through the registry with an integrity hash from the lock metadata,
# so there is no separate digest to carry here: the version pin is the whole
# control. The package installs a native binary at bin/claude.exe, and that
# binary is the long-lived process holding GH_TOKEN and the provider key, so
# it is made execute-only for the same reason as Cursor's `node` (#61): a
# same-uid sibling tenant cannot read its /proc/<pid>/environ. The `test`
# fails the build if a release moves the binary.
#
# The pin is also a floor set by the model: the CLI refuses a model released
# after it ("Claude Code <v> does not support this model"). Move it in the
# same change as a model bump in phoebe.config.ts. Opus 5.6 and Sonnet 5.6 need
# 2.1.354 or newer.
ARG CLAUDE_CODE_VERSION=2.1.358
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && claude_bin="$(npm root -g)/@anthropic-ai/claude-code/bin/claude.exe" \
 && test -f "$claude_bin" \
 && chmod 0711 "$claude_bin"
# phoebe:end-provider claude

# phoebe:provider cursor
# Cursor's agent CLI, which the "cursor" provider spawns as `agent`.
#
# This is deliberately NOT the `curl https://cursor.com/install | bash` one-liner
# Cursor documents. Cursor publishes no checksums and no `latest` indirection,
# but its installer does resolve to a plain versioned artifact, which is what we
# pin to. The digests below are ours, computed on 2026-11-26 by fetching both
# architectures' tarballs from the URL below — they pin the build, they are not
# a vendor attestation.
#
# To bump: run the vendor installer once and read the version out of the
# DOWNLOAD_URL it echoes, then `sha256sum` the linux/x64 *and* linux/arm64
# tarballs. Both, even if you only build one — an unchecked digest for the other
# arch turns into a hard build failure the day someone builds on it.
#
# Both symlink names on purpose: the engine spawns `agent`, but the vendor
# installer we replaced also created `cursor-agent`, and Cursor's own docs use
# that name. Dropping it would make this a silent behaviour regression for
# anyone whose scripts follow those docs.
#
# `chmod 0711 …/node` is the multi-tenant secret-isolation guard (#61), and it
# is deliberately on `node`, not on the `cursor-agent` entry point. Every entry
# point the vendor ships — `cursor-agent`, `cursor-agent-svc`, `cursor-askpass`
# — is a *shell script* that just execs this bundled `node`; a shell script must
# stay readable by its interpreter, so chmod-ing the entry point 0711 only makes
# it fail to run (`bash: …/agent: Permission denied`, exit 126). `node` is the
# one binary that actually holds the agent's environment — GH_TOKEN and the
# active provider's API key (src/agent-env.ts) — in a long-lived process. Making
# it execute-only-to-others (root-owned 0711) means the unprivileged uid can
# exec it but not read it, and the kernel makes an exec of an unreadable binary
# non-dumpable (fs/exec.c would_dump(); note this is not AT_SECURE, which stays
# 0 for a plain unprivileged exec): a same-uid sibling tenant cannot read its
# /proc/<pid>/environ and lift the keyring. One chmod covers all three entry
# points, since they funnel through this same `node`. Execute-only ELFs run
# fine (the loader maps the image; the readable .node addons load normally).
ARG CURSOR_AGENT_VERSION=2026.11.22-e9042b2
ARG CURSOR_AGENT_SHA256_X64=7663b1c5d1b56e095ef8e23bef38d66df6cfd665c4873470214e0e411f0f97b3
ARG CURSOR_AGENT_SHA256_ARM64=7b7dd0020fb9a2a9e1e7e3f39e2f9f512d1dd9577174ecda8aa82ac31dbc9565
# Set by BuildKit; the fallback keeps the classic builder working.
ARG TARGETARCH
RUN set -eux; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) cursor_arch=x64;   cursor_sha="${CURSOR_AGENT_SHA256_X64}" ;; \
      arm64) cursor_arch=arm64; cursor_sha="${CURSOR_AGENT_SHA256_ARM64}" ;; \
      *) echo "cursor-agent publishes no build for ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/cursor-agent.tar.gz \
      "https://downloads.cursor.com/lab/${CURSOR_AGENT_VERSION}/linux/${cursor_arch}/agent-cli-package.tar.gz"; \
    echo "${cursor_sha}  /tmp/cursor-agent.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/cursor-agent; \
    tar --strip-components=1 -xzf /tmp/cursor-agent.tar.gz -C /opt/cursor-agent; \
    chmod 0711 /opt/cursor-agent/node; \
    rm /tmp/cursor-agent.tar.gz; \
    ln -s /opt/cursor-agent/cursor-agent /usr/local/bin/agent; \
    ln -s /opt/cursor-agent/cursor-agent /usr/local/bin/cursor-agent
# phoebe:end-provider cursor

# phoebe:provider codex
# Codex, which the "codex" provider spawns as `codex`. Pinned like Claude Code;
# npm's integrity hash covers the tarball. The package is a small node launcher,
# and the agent itself is a native binary npm pulls in as a platform package.
# That binary is the long-lived process holding GH_TOKEN and the provider key,
# so it is made execute-only for the same reason as Cursor's `node` (#61): a
# same-uid sibling tenant cannot read its /proc/<pid>/environ. The `test` fails
# the build if a release moves the binary somewhere this `find` misses.
ARG CODEX_VERSION=0.180.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}" \
 && codex_bin="$(find "$(npm root -g)/@openai/codex" -path '*/vendor/*/bin/codex' -type f)" \
 && test -n "$codex_bin" \
 && chmod 0711 $codex_bin
# phoebe:end-provider codex

# phoebe:provider pi
# Pi, which the "pi" provider spawns as `pi`. Pinned like Claude Code; npm's
# integrity hash covers the tarball, and nothing updates it at run time (`pi
# update` is a command a person runs). The package ships no binary of its own:
# `pi` is a script the system node runs, so the long-lived process holding the
# provider key is that node, which the `chmod 0711` below the provider blocks
# makes execute-only (#61). Keep that line if you copy this block elsewhere.
# The `grep` fails the build if a release stops being a node script, since a
# binary would need a chmod of its own.
ARG PI_CODING_AGENT_VERSION=1.12.0
RUN npm install -g "@earendil-works/pi-coding-agent@${PI_CODING_AGENT_VERSION}" \
 && head -n 1 "$(command -v pi)" | grep -qx '#!/usr/bin/env node'
# phoebe:end-provider pi

# phoebe:provider opencode
# OpenCode, which the "opencode" provider spawns as `opencode acp`. Pinned like
# Claude Code; npm's integrity hash covers the tarball. The package's install
# script links the native binary for this machine at bin/opencode.exe, on Linux
# too, and npm runs that script only for a package it is told to allow. That
# binary is the long-lived process holding the provider key, so it is made
# execute-only for the same reason as Cursor's `node` (#61): a same-uid sibling
# tenant cannot read its /proc/<pid>/environ. The `test` fails the build if a
# release moves the binary. Until the install script runs, a stub that only
# prints an error sits at the same path, so `--version` checks for that.
#
# The ENV keeps OpenCode on this version when a person runs it in the container.
# The engine sets the same variable on every agent run.
ARG OPENCODE_VERSION=1.19.6
ENV OPENCODE_DISABLE_AUTOUPDATE=1
RUN npm install -g --allow-scripts=opencode-ai "opencode-ai@${OPENCODE_VERSION}" \
 && opencode_bin="$(npm root -g)/opencode-ai/bin/opencode.exe" \
 && test -f "$opencode_bin" \
 && "$opencode_bin" --version \
 && chmod 0711 "$opencode_bin"
# phoebe:end-provider opencode

# phoebe:provider antigravity
# Google's Antigravity CLI, which the "antigravity" provider spawns as `agy acp`.
# Its documented installer, a `curl … | bash` one-liner, takes the newest build
# and turns on self-updates, so this fetches the same tarball at a pinned version
# and build instead. Google publishes a SHA-512 for its newest build only. The
# digests below were computed on 2026-12-28 from tarballs that matched it.
#
# To bump by hand: read the version, the build and the SHA-512 for each
# architecture from the two manifests the installer reads,
#   https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json
#   https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json
# download both tarballs, check them with `sha512sum`, and pin the `sha256sum` of
# each. The number after the version in the URL is the build. All four ARGs move
# together.
#
# The tarball holds one native binary, `antigravity`. It is the long-lived process
# holding the provider key, so it is made execute-only for the same reason as
# Cursor's `node` (#61): a same-uid sibling tenant cannot read its
# /proc/<pid>/environ. The `test` fails the build if a release renames it, and
# `--version` fails it if the binary does not run here.
#
# The ENV keeps Antigravity on this version when a person runs it in the
# container. The engine sets the same variable on every agent run.
ARG ANTIGRAVITY_VERSION=1.6.4
ARG ANTIGRAVITY_BUILD=4620199824064512
ARG ANTIGRAVITY_SHA256_X64=67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0
ARG ANTIGRAVITY_SHA256_ARM64=eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true
# Set by BuildKit; the fallback keeps the classic builder working.
ARG TARGETARCH
RUN set -eux; \
    agy_arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$agy_arch" in \
      amd64) agy_path=linux-x64/cli_linux_x64;   agy_sha="${ANTIGRAVITY_SHA256_X64}" ;; \
      arm64) agy_path=linux-arm/cli_linux_arm64; agy_sha="${ANTIGRAVITY_SHA256_ARM64}" ;; \
      *) echo "Antigravity publishes no build for ${agy_arch}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/antigravity.tar.gz \
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_VERSION}-${ANTIGRAVITY_BUILD}/${agy_path}.tar.gz"; \
    echo "${agy_sha}  /tmp/antigravity.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/antigravity-cli; \
    tar -xzf /tmp/antigravity.tar.gz -C /opt/antigravity-cli; \
    rm /tmp/antigravity.tar.gz; \
    test -f /opt/antigravity-cli/antigravity; \
    /opt/antigravity-cli/antigravity --version; \
    chmod 0711 /opt/antigravity-cli/antigravity; \
    ln -s /opt/antigravity-cli/antigravity /usr/local/bin/agy
# phoebe:end-provider antigravity

# phoebe:provider grok
# xAI's Grok CLI, which the "grok" provider spawns as `grok agent … stdio`.
#
# This installs the native binary from its platform package on npm, not the
# launcher package, @xai-official/grok. The launcher can run a copy of the binary
# from $GROK_HOME/bin, and a volume on ~/.grok would keep that copy at an old
# version. The platform package holds the binary as one Brotli file, which the
# image's own node unpacks.
#
# The digests are the `sha256sum` of each tarball, computed on 2026-12-29 from
# tarballs that matched the SHA-512 npm publishes. To bump by hand: run
# `npm view @xai-official/grok version` for the newest version, because the
# platform packages' own `latest` tag points at an old one. Download both
# tarballs, compare each with
# `npm view @xai-official/grok-linux-x64@<version> dist.integrity` (and arm64),
# and move all three ARGs together.
#
# The binary is the long-lived process holding the provider key, so it is made
# execute-only for the same reason as Cursor's `node` (#61): a same-uid sibling
# tenant cannot read its /proc/<pid>/environ. `--version` fails the build if the
# binary does not run here.
#
# /home/phoebe/.grok holds the sign-in, `auth.json`. It is created here, owned by
# phoebe, so that a named volume mounted there gets the right owner
# (docs/configuration.md → "Grok").
#
# The ENV keeps Grok on this version when a person runs it in the container. The
# engine sets the same variable on every agent run.
ARG GROK_VERSION=1.0.121
ARG GROK_SHA256_X64=f285176a2325e41c3c00a358cbd8611537858b64e9921e02331e8c22664c9c3e
ARG GROK_SHA256_ARM64=86be3784791f67201caeabc228f888ac33679e901680d03f4500185199f08bf1
ENV GROK_DISABLE_AUTOUPDATER=1
# Set by BuildKit; the fallback keeps the classic builder working.
ARG TARGETARCH
RUN set -eux; \
    grok_target="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$grok_target" in \
      amd64) grok_arch=x64;   grok_sha="${GROK_SHA256_X64}" ;; \
      arm64) grok_arch=arm64; grok_sha="${GROK_SHA256_ARM64}" ;; \
      *) echo "Grok publishes no build for ${grok_target}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/grok.tgz \
      "https://registry.npmjs.org/@xai-official/grok-linux-${grok_arch}/-/grok-linux-${grok_arch}-${GROK_VERSION}.tgz"; \
    echo "${grok_sha}  /tmp/grok.tgz" | sha256sum -c -; \
    mkdir -p /opt/grok-cli; \
    tar --strip-components=2 -xzf /tmp/grok.tgz -C /opt/grok-cli package/bin/grok.br; \
    node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[2], require("node:zlib").brotliDecompressSync(fs.readFileSync(process.argv[1])))' \
      /opt/grok-cli/grok.br /opt/grok-cli/grok; \
    rm /tmp/grok.tgz /opt/grok-cli/grok.br; \
    chmod 0711 /opt/grok-cli/grok; \
    HOME=/tmp/grok-home /opt/grok-cli/grok --version; \
    rm -rf /tmp/grok-home; \
    ln -s /opt/grok-cli/grok /usr/local/bin/grok; \
    install -d -o phoebe -g phoebe -m 0700 /home/phoebe/.grok
# phoebe:end-provider grok

# The system node — used by the supervisor (`phoebe boot`), every engine child,
# the Codex launcher, and Pi — is made execute-only, like Cursor's
# vendored `node` in its block above. Those long-lived processes hold the
# deployment GH_TOKEN and any provider key. Making this binary non-readable to
# others (root-owned 0711) causes the kernel to make each exec non-dumpable
# (the unreadable-binary path in fs/exec.c, not AT_SECURE) — a same-uid sibling
# cannot read /proc/<pid>/environ to lift those secrets. Execute-only ELFs load
# fine; the shebang shims (`npm`, `codex`, `pi`) are read by the *kernel*,
# not by node. Together with the provider blocks' own chmods this covers every
# Phoebe process in the image.
RUN chmod 0711 "$(command -v node)"

# Consumer install command, kept as an ARG so it lands in the image metadata
# and can be inspected with `docker image inspect`. The engine re-runs the
# command inside each worktree; this is just documentation for operators.
ARG PHOEBE_INSTALL_COMMAND="{{INSTALL_COMMAND}}"
LABEL phoebe.install-command="${PHOEBE_INSTALL_COMMAND}"

# The mint drop (docs/remote.md, docs/adr/0002-…): the root-only directory a
# pairing code's hash passes through on its way to the bootstrapper. `phoebe
# pair` runs as root and writes here; the bootstrapper (uid 10001) only reads.
# It has to exist in the image, root-owned, on no volume — a volume or a tmpfs
# over /run would silently break minting, which is what the doctor `remote`
# check looks for. Empty at rest.
RUN mkdir -p /run/phoebe-mint && chown root:root /run/phoebe-mint && chmod 0755 /run/phoebe-mint

# Execution-gate marker: the engine refuses to mutate a clone, launch an agent,
# or push unless `/.phoebe-container` exists (src/execution-gate.ts). Without it
# the container refuses every non-dry-run unit. Root-owned and read-only to us
# on purpose — the gate is only ever tested for existence, never written.
RUN touch /.phoebe-container

# The privilege drop. Everything past this line — `boot`, the engine, the agent
# child, and your repo's install/check/test commands — runs unprivileged.
#
# Two things this constrains:
#   * Anything the workload writes must be under /data (the volumes above) or
#     $HOME. That covers the package manager and provider CLI caches, which is
#     why HOME is set explicitly rather than left to the runtime: the engine
#     forwards HOME to the agent child, and an unwritable one breaks the
#     provider CLI in ways that surface as unrelated errors.
#   * Files you bind-mount in (phoebe.config.ts, prompts/) must be readable by
#     *other* — the default 0644 from a git checkout is, but a 0600 file is not
#     and boot will fail to read its config.
ENV HOME=/home/phoebe
USER phoebe

# Compose's `command:` fully replaces `CMD` (it does not append to
# `ENTRYPOINT`), so the whole `phoebe boot` invocation must live in
# `ENTRYPOINT` — otherwise a compose `command: ["--run-once"]` would strip the
# bootstrapper away and tini would try to exec `--run-once` as a program.
# Keeping `CMD []` here means the compose files only ever contribute engine
# flags, which `boot` forwards to the engine it launches.
ENTRYPOINT ["/usr/bin/tini", "--", "phoebe", "boot"]
CMD []
