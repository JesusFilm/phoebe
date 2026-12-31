FROM node:26-bookworm-slim AS node
RUN apt-get update \
 && apt-get install -y --no-install-recommends patchelf \
 && mkdir -p /opt/phoebe/node/bin /opt/phoebe/node/lib \
 && cp /usr/local/bin/node /opt/phoebe/node/bin/node \
 && cp -L /usr/lib/*-linux-gnu/libatomic.so.1 /opt/phoebe/node/lib/libatomic.so.1 \
 && patchelf --set-rpath '$ORIGIN/../lib' /opt/phoebe/node/bin/node

FROM tenant
USER 0:0
WORKDIR /
COPY --link --from=node /opt/phoebe/node/ /opt/phoebe/node/
COPY --link --from=orchestrator /usr/local/lib/node_modules/@anthropic-a[i]/claude-code /opt/phoebe/cli/claude/
COPY --link --from=orchestrator /opt/cursor-agen[t] /opt/phoebe/cli/cursor/
COPY --link --from=orchestrator /usr/local/lib/node_modules/@opena[i]/codex /opt/phoebe/cli/codex/
COPY --link --from=orchestrator /usr/local/lib/node_modules/@earendil-work[s]/pi-coding-agent /opt/phoebe/cli/pi/
COPY --link --from=orchestrator /usr/local/lib/node_modules/opencode-a[i] /opt/phoebe/cli/opencode/
COPY --link --from=orchestrator /opt/antigravity-cl[i] /opt/phoebe/cli/antigravity/
COPY --link --from=orchestrator /opt/grok-cl[i] /opt/phoebe/cli/grok/
COPY --link --chmod=0755 src/runner/image/bin /opt/phoebe/bin/
COPY --link package.json /opt/phoebe/
COPY --link src /opt/phoebe/src/
HEALTHCHECK NONE
STOPSIGNAL SIGTERM
ENTRYPOINT ["/bin/sh", "/opt/phoebe/src/runner/image/start.sh"]
