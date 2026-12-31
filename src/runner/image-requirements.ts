import { statSync } from "node:fs";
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

/**
 * What to add to the image before units can run in it, or null when it has all
 * they need: git, `bash` and CA certificates. `path` is the image's `PATH`.
 */
export function imageProblem(opts: { path: string; root?: string }): string | null {
  const { path, root = "/" } = opts;
  const folders = path.split(delimiter).filter((folder) => folder !== "");
  const hasCommand = (name: string): boolean =>
    folders.some((folder) => isFile(join(root, folder, name)));

  const missing = [
    ...["git", "bash"].filter((name) => !hasCommand(name)),
    ...(CA_BUNDLES.some((bundle) => isFile(join(root, bundle))) ? [] : ["ca-certificates"]),
  ];
  if (missing.length === 0) return null;
  return (
    `This image lacks something that units need. Install ${missing.join(", ")} in the ` +
    `Dockerfile or devcontainer.json it is built from.`
  );
}
