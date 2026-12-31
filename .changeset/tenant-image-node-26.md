---
"phoebe-agent": patch
---

The Node that `phoebe start` adds to a tenant's own image is now version 26 instead of 24. It comes with its own copy of `libatomic`, which Node 26 needs and most base images do not have, so your Dockerfile does not have to install it. The image still needs glibc 2.28 or newer.
