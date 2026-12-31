import { text } from "node:stream/consumers";
import { createLocalFiles } from "../local-files.ts";
import type { CleanUpTask } from "./clean-up-process.ts";
import { sentError } from "./protocol.ts";
import { emptyFolder } from "./unit-home.ts";

const task = JSON.parse(await text(process.stdin)) as CleanUpTask;
try {
  if ("empty" in task) emptyFolder(task.empty);
  else await createLocalFiles(() => {}, task.folders).files.remove(task.remove);
} catch (error) {
  process.stdout.write(sentError(error));
  process.exitCode = 1;
}
