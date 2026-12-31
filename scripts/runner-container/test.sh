#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
docker build --file scripts/runner-container/Dockerfile --tag phoebe-runner-test .
docker run --rm --init \
  --cap-drop ALL \
  --cap-add SETUID --cap-add SETGID --cap-add KILL --cap-add CHOWN \
  --security-opt no-new-privileges \
  --memory 1g --memory-swap 1g \
  phoebe-runner-test
