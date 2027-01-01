import { posix } from "node:path";
import type { ContainerField } from "./tenant-container.ts";

/** Holds a tenant image's {@link ImageRecord}, as JSON, in that image. */
export const IMAGE_RECORD_ENV = "PHOEBE_IMAGE_MADE_FROM";

/** What a tenant's own image was made from, for its engine to tell whether that changed. */
export type ImageRecord = {
  /** The Dockerfile or `devcontainer.json` that `container` named. */
  readonly file: string;
  readonly target: string | null;
  /** The git blob of each file on the default branch that decides on a rebuild. Null for one that was not there. */
  readonly files: Readonly<Record<string, string | null>>;
};

function whatChanged(
  { file, target, files }: ImageRecord,
  opts: {
    readonly container: ContainerField;
    readonly defaultBranch: string;
    readonly blobAt: (path: string) => string | null;
  },
): string | null {
  const { container, defaultBranch, blobAt } = opts;
  const named = posix.normalize(container.dockerfile ?? container.devcontainer);
  if (named !== file) return `it was made from ${file}, and \`container\` now names ${named}`;
  if ((container.target ?? null) !== target) return "`container.target` changed after it was built";
  const changed = Object.keys(files).filter((path) => blobAt(path) !== files[path]);
  if (changed.length === 0) return null;
  return `${changed.join(" and ")} changed on ${defaultBranch} after it was built`;
}

/** Why the image that `record` describes is out of date and what to do, or null when it is not. */
export function whyOutOfDate(
  record: string,
  opts: Parameters<typeof whatChanged>[1],
): string | null {
  const change = whatChanged(JSON.parse(record) as ImageRecord, opts);
  if (change === null) return null;
  return (
    `The image of this tenant's container is out of date: ${change}. Units keep using it. Run ` +
    `\`phoebe start\` on the host, which builds a new one and replaces the container once its ` +
    `units are done.`
  );
}
