---
"phoebe-agent": patch
---

The container Dockerfile that `phoebe init` scaffolds now sets Claude Code's native binary to `0711` after installing it. Recent Claude Code releases install a native binary at `bin/claude.exe` with mode `0755`, instead of running on the image's `node`. Because that binary was readable, another process running under the same uid could read the agent's `/proc/<pid>/environ` and copy its provider key. Execute-only is the same protection Cursor's `node` and Codex's binary already get. If a release moves the binary, the build now fails. Existing images get the change when you copy the new Claude block from the template into your Dockerfile.
