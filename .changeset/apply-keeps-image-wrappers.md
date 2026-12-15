---
"phoebe-agent": patch
---

The companion no longer deletes a wrapper script that an image puts at `/usr/local/bin/claude`, `codex`, `agent` or `cursor-agent`. Before, a live apply in the companion replaced that command with a symlink to the new version. Now the apply replaces the command only when it is a symlink or missing. When it is a regular file, the apply stops before it installs anything. The companion then shows the error line, which names the file and says to change the version in the image. A stock image, where npm puts a symlink there, applies as before.
