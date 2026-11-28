---
"phoebe-agent": patch
---

The container template `phoebe init` scaffolds now pins Claude Code to `2.1.332`, up from `2.1.287`. An existing `container/Dockerfile` is left alone. To pick the new version up, change `ARG CLAUDE_CODE_VERSION` to `2.1.332` and rebuild the image.
