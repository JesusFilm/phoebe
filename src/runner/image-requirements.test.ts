import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { imageProblem, imageProblemIn, missingFromImage } from "./image-requirements.ts";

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
  expect(missingFromImage({ path: PATH, root })).toEqual([]);
});

test.each([
  [["git"], ["/usr/bin/bash", DEBIAN]],
  [["bash"], ["/usr/bin/git", DEBIAN]],
  [["ca-certificates"], ["/usr/bin/git", "/usr/bin/bash"]],
  [["git", "bash", "ca-certificates"], []],
])("what an image does not have is named: %j", (missing, files) => {
  expect(missingFromImage({ path: PATH, root: imageWith(...files) })).toEqual(missing);
});

test("a group that units have to join counts, and only its whole name does", () => {
  const root = imageWith("/usr/bin/git", "/usr/bin/bash", DEBIAN);
  const lacksIt = ["the group node"];
  expect(missingFromImage({ path: PATH, group: "node", root })).toEqual(lacksIt);
  mkdirSync(join(root, "etc"), { recursive: true });
  writeFileSync(join(root, "etc", "group"), "root:x:0:\nnodejs:x:7:\n");
  expect(missingFromImage({ path: PATH, group: "node", root })).toEqual(lacksIt);
  writeFileSync(join(root, "etc", "group"), "root:x:0:\nnode:x:1000:\n");
  expect(missingFromImage({ path: PATH, group: "node", root })).toEqual([]);
});

test("what a runner logged about its image is found again", () => {
  const problem = imageProblem(["git", "bash"]);
  expect(imageProblemIn(`[phoebe-runner] ${problem}\n[phoebe-runner] Listening\n`)).toBe(problem);
  expect(imageProblemIn("[phoebe-runner] Listening on port 7464.\n")).toBeNull();
});

test("a command that is not on the image's PATH does not count", () => {
  const root = imageWith("/opt/git/bin/git", "/usr/bin/bash", DEBIAN);
  expect(missingFromImage({ path: PATH, root })).toEqual(["git"]);
});
