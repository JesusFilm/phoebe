import { readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

const CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function hasGroup(file: string, group: string): boolean {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .some((line) => line.startsWith(`${group}:`));
  } catch {
    return false;
  }
}

/**
 * What units need and the image does not have: git, `bash`, CA certificates, or
 * the `group` that units have to join. `path` is the image's `PATH`.
 */
export function missingFromImage(opts: { path: string; group?: string; root?: string }): string[] {
  const { path, group, root = "/" } = opts;
  const folders = path.split(delimiter).filter((folder) => folder !== "");
  const hasCommand = (name: string): boolean =>
    folders.some((folder) => isFile(join(root, folder, name)));

  return [
    ...["git", "bash"].filter((name) => !hasCommand(name)),
    ...(CA_BUNDLES.some((bundle) => isFile(join(root, bundle))) ? [] : ["ca-certificates"]),
    ...(group === undefined || hasGroup(join(root, "etc", "group"), group)
      ? []
      : [`the group ${group}`]),
  ];
}

const IMAGE_LACKS = "The image of this tenant's container lacks";

/** One sentence that names what {@link missingFromImage} found. */
export function imageProblem(missing: readonly string[]): string {
  return `${IMAGE_LACKS} ${missing.join(", ")}.`;
}

/** The sentence of {@link imageProblem} in what a runner logged, or null when it is not there. */
export function imageProblemIn(log: string): string | null {
  const line = log.split("\n").findLast((text) => text.includes(IMAGE_LACKS));
  return line === undefined ? null : line.slice(line.indexOf(IMAGE_LACKS)).trim();
}
