import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { imageProblem } from "./image-requirements.ts";

function imageWith(...files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "phoebe-image-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "x");
  }
  return root;
}

const PATH = "/usr/local/bin:/usr/bin";
const DEBIAN = "/etc/ssl/certs/ca-certificates.crt";
const RED_HAT = "/etc/pki/tls/certs/ca-bundle.crt";

test.each([DEBIAN, RED_HAT])("an image with git, bash and %s has all that units need", (bundle) => {
  const root = imageWith("/usr/local/bin/git", "/usr/bin/bash", bundle);
  expect(imageProblem({ path: PATH, root })).toBeNull();
});

test.each([
  ["git", ["/usr/bin/bash", DEBIAN]],
  ["bash", ["/usr/bin/git", DEBIAN]],
  ["ca-certificates", ["/usr/bin/git", "/usr/bin/bash"]],
  ["git, bash, ca-certificates", []],
])("an image without %s is told to install it", (missing, files) => {
  const problem = imageProblem({ path: PATH, root: imageWith(...files) });
  expect(problem).toContain(`Install ${missing} in the Dockerfile`);
});

test("a command that is not on the image's PATH does not count", () => {
  const root = imageWith("/opt/git/bin/git", "/usr/bin/bash", DEBIAN);
  expect(imageProblem({ path: PATH, root })).toContain("Install git in");
});
