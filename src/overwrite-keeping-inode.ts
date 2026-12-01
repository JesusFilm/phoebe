import { writeFileSync } from "node:fs";

/**
 * Replace a file's content on its existing inode. `compose.yml` bind-mounts the
 * config as a single file, so a write-temp-then-rename would give the host a
 * new inode the container never sees.
 */
export function overwriteKeepingInode(path: string, content: string): void {
  writeFileSync(path, content);
}
