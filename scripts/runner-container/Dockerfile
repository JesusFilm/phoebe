FROM node:26-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd shared-tools \
 && mkdir /opt/shared-tools \
 && echo "for the group alone" > /opt/shared-tools/licence \
 && chgrp shared-tools /opt/shared-tools/licence \
 && chmod 0640 /opt/shared-tools/licence

COPY . /opt/phoebe
WORKDIR /opt/phoebe

ENV PHOEBE_RUNNER_TEST_IMAGE=1
CMD ["node_modules/.bin/vp", "test", "src/runner/container.test.ts"]
