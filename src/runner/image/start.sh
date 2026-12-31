#!/bin/sh
if [ -n "${NODE_OPTIONS+set}" ]; then
  export PHOEBE_UNIT_NODE_OPTIONS="$NODE_OPTIONS"
fi
unset NODE_OPTIONS
node=/opt/phoebe/node/bin/node

if ! problem=$("$node" --version 2>&1); then
  echo "[phoebe-runner] This image's system is not supported: $problem"
  echo "[phoebe-runner] It needs glibc 2.28 or newer, on x64 or arm64. Alpine and distroless images do not work. Start the Dockerfile from an image such as debian:12 or ubuntu:24.04."
  exit 1
fi

export PATH="/opt/phoebe/bin${PATH:+:$PATH}"
exec "$node" /opt/phoebe/src/runner/main.ts
