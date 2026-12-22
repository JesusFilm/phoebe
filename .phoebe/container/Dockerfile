# Dogfood runtime image — Phoebe working its own repo.
#
# Adapted from the `phoebe init` scaffold (templates/container/Dockerfile).
# The deviations from the shipped template are marked below; everything else
# is the same image the scaffold produces. In particular the hardening — the
# unprivileged user, the pre-owned /data mount points, and the pinned provider
# CLI — is NOT a permitted deviation, and `src/container-image.test.ts` asserts
# the two files stay in step on all three.

# Renovate, for the dependency kinds' Renovate source (ADR 0003). The same
# pinned build stage as templates/container/Dockerfile; the note there says why
# `re2` has to compile in the full image and what the `test -f` catches. Keep
# the version equal to the template's: the engine's report parser is tested
# against a report recorded from exactly that version.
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
# two volume mount points, created *now* while we are still root. Docker seeds
# a fresh named volume from the image's contents at that path, ownership
# included — so a mount point that does not exist here is created root-owned
# and unwritable after the drop. The engine nests
# /data/repos/<owner>/<repo>/{repo,worktrees,state} under the phoebe-owned root.
RUN useradd --create-home --shell /bin/bash --uid 10001 --user-group phoebe \
 && mkdir -p /data/repos /data/engine \
 && chown -R phoebe:phoebe /data

# DOGFOOD DEVIATION: enable corepack so `pnpm` (pinned via package.json's
# `packageManager`) is on PATH for the engine's installCommand and the agent's
# check/test gates. This repo is a pnpm + vite-plus toolchain, not npm.
#
# The pnpm every work unit runs is prepared here, as root, into a root-owned
# COREPACK_HOME that `phoebe` can read and execute but not write (#780). It
# used to be downloaded on first use into a phoebe-owned /opt/corepack, and
# corepack reuses a cached version without re-checking it. One unit's agent
# could then rewrite that pnpm, and every later unit's install, check, test and
# ready would run the rewritten code with that unit's GH_TOKEN and provider key.
#
# Why bake it rather than give each unit a throwaway COREPACK_HOME: no
# per-unit download (pnpm 12 is a JS wrapper plus a ~60MB native binary), no
# engine plumbing to point each unit at its own home, and nothing fetched from
# the network at run time. The cost is a second copy of the version
# package.json's `packageManager` names. PNPM_VERSION below has to equal it:
# src/container-image.test.ts fails when the two drift, and renovate.json bumps
# both in one PR. An image older than a pnpm bump on main can't fetch the new
# version (the home is read-only), so installs fail until the image is
# rebuilt; `run.sh` rebuilds on every launch, so relaunch after pulling.
#
# The three steps, all as root:
#   - `corepack install -g` downloads the pinned pnpm and records it in
#     lastKnownGood.json, so `pnpm` outside any project also resolves to it
#     without a fetch or a write.
#   - Running it once makes pnpm 12's wrapper download its native binary
#     (`pnpm-native`, kept next to the wrapper). Left to first use, that
#     download would run as `phoebe` and die on the read-only home.
#   - `test -x` fails the build if the binary didn't land.
# With the pinned version cached, corepack writes nothing to its home at run
# time: lastKnownGood.json is only rewritten after a download, and the
# out-of-project default lookup swallows its write error.
#
# The agent child gets COREPACK_HOME through the engine's env allowlist
# (src/agent-env.ts). Without it the agent's corepack fell back to
# ~/.cache/node/corepack, a second phoebe-owned copy with the same problem.
# pnpm 12 keeps its own downloads of a pinned version under
# ~/.local/share/pnpm/package-manager-store, but only when the pnpm running
# differs from the pin, and corepack always runs exactly the pin.
#
# COREPACK_ENABLE_DOWNLOAD_PROMPT=0: a corepack download otherwise stops to ask
# "Do you want to continue? [Y/n]" on a TTY. The engine runs installCommand
# non-interactively, so the prompt has no one to answer it and boot hangs. With
# the pin baked in nothing should download at run time, but a version bump the
# image hasn't caught up with should fail, not hang.
#
# node:26 no longer ships corepack (Node dropped it from the distribution in
# 25), so install it from npm first; `corepack enable` on the bare image is
# "command not found" and the build dies here. The floor is 0.34.5: older
# releases expect pnpm's entry at bin/pnpm.cjs, pnpm 12 ships bin/pnpm.mjs,
# and the shim dies with MODULE_NOT_FOUND on the first `pnpm install`.
ENV COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ARG PNPM_VERSION=12.29.0
RUN npm install -g corepack@0.37.0 \
 && corepack enable \
 && corepack install -g "pnpm@${PNPM_VERSION}" \
 && corepack "pnpm@${PNPM_VERSION}" --version \
 && test -x "/opt/corepack/v1/pnpm/${PNPM_VERSION}/pnpm-native" \
 && chmod -R go-w /opt/corepack

# Renovate from the build stage above, run by the image's own node. Root-owned
# under /usr/local, which `phoebe` only reads. Identical to the template, and
# asserted so in src/container-image.test.ts.
COPY --from=renovate-build /usr/local/lib/node_modules/renovate /usr/local/lib/node_modules/renovate
RUN ln -s ../lib/node_modules/renovate/dist/renovate.js /usr/local/bin/renovate

# Provider agent CLI: Claude Code alone, because this deployment's
# `defaultProvider` is "claude" (phoebe.config.ts) and no kind here names
# another. The block is the template's own (templates/container/Dockerfile,
# where the notes on pinning live), markers and all, so `phoebe init --providers
# claude` scaffolds the same install. Its ARG and RUN must match the
# template's byte for byte (asserted in src/container-image.test.ts).
#
# The pin is also a floor set by the model policy: claude-opus-5-6 and
# claude-sonnet-5-6 (phoebe.config.ts) need 2.1.354 or newer. Move this pin in
# the same change as any model bump there, and the template's with it.

# phoebe:provider claude
# Claude Code, which the "claude" provider spawns as `claude`. npm resolves the
# tarball through the registry with an integrity hash from the lock metadata,
# so there is no separate digest to carry here: the version pin is the whole
# control. The package installs a native binary at bin/claude.exe, and that
# binary is the long-lived process holding GH_TOKEN and the provider key, so
# it is made execute-only for the same reason as Cursor's `node` (#61): a
# same-uid sibling tenant cannot read its /proc/<pid>/environ. The `test`
# fails the build if a release moves the binary.
ARG CLAUDE_CODE_VERSION=2.1.355
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && claude_bin="$(npm root -g)/@anthropic-ai/claude-code/bin/claude.exe" \
 && test -f "$claude_bin" \
 && chmod 0711 "$claude_bin"
# phoebe:end-provider claude

# The image's own `node` made execute-only, as in the template. The supervisor
# and every engine child run on it, so without this the long-lived processes
# holding GH_TOKEN are ordinary execs and stay dumpable — a same-uid sibling
# tenant could read their /proc/<pid>/environ (#61). Non-readable is enough:
# the exec still maps the image, the kernel marks it non-dumpable
# (would_dump() in fs/exec.c — not AT_SECURE), and the shebang shims
# (`npm`, `corepack`) are read by the *kernel*, not by node.
RUN chmod 0711 "$(command -v node)"

# DOGFOOD DEVIATION: no `npm install -g phoebe-agent`.
#
# The scaffold installs the bootstrapper from npm and lets it check the engine
# out from GitHub. Here BOTH come from the host working tree mounted at
# /opt/phoebe-engine (container/compose.yml), which is the entire point of the
# dogfood: run exactly what is checked out. That also sidesteps npm still only
# publishing the `phoebe-agent@0.0.0` stub, which has no `boot` at all.
#
# So the image carries no Phoebe code, and nothing here needs rebuilding when
# `src/` or `bootstrap/` changes. Compose overrides the entrypoint to run the
# mounted bootstrapper: `node /opt/phoebe-engine/bootstrap/cli.ts boot`.

# Consumer install command, kept as an ARG so it lands in the image metadata
# and can be inspected with `docker image inspect`. The engine re-runs the
# command inside each worktree; this is just documentation for operators.
ARG PHOEBE_INSTALL_COMMAND="pnpm install --frozen-lockfile"
LABEL phoebe.install-command="${PHOEBE_INSTALL_COMMAND}"

# Execution-gate marker: the engine refuses to mutate a clone, launch an agent,
# or push unless `/.phoebe-container` exists (src/execution-gate.ts). Without it
# the container refuses every non-dry-run unit.
RUN touch /.phoebe-container

# The mint drop (docs/remote.md, ADR 0002): the one directory only root writes,
# where `phoebe pair` leaves a pairing-code hash for the bootstrapper. Created
# root-owned 0755 before the drop below; identical to the scaffold, and asserted
# so in src/container-image.test.ts.
RUN mkdir -p /run/phoebe-mint && chown root:root /run/phoebe-mint && chmod 0755 /run/phoebe-mint

# DOGFOOD DEVIATION: a `phoebe` on PATH that runs the mounted bootstrapper.
#
# The scaffold's `npm install -g` puts one there; this image carries no Phoebe
# code (see above), but the host verbs that exec into the container — `phoebe
# pair`, `phoebe sessions`, the `remote-url` hand-off — exec plain `phoebe`, so
# the dogfood needs the same name to resolve. A two-line shim onto the mount.
RUN printf '#!/bin/sh\nexec node /opt/phoebe-engine/bootstrap/cli.ts "$@"\n' > /usr/local/bin/phoebe \
 && chmod 0755 /usr/local/bin/phoebe

# The privilege drop. Everything past this line runs unprivileged. Identical to
# the shipped template, and asserted so.
#
# DOGFOOD DEVIATION (consequence, not a difference in these lines): the working
# tree is mounted read-only at /opt/phoebe-engine and has to stay readable by
# *other* for this user to run the bootstrapper off it — a git checkout's
# default 0644/0755 is, so this costs nothing in practice.
ENV HOME=/home/phoebe
USER phoebe

# No ENTRYPOINT here: compose supplies it, because the bootstrapper this image
# runs lives on the mount rather than in the image (see the deviation above).
