import { expect, test } from "vite-plus/test";
import { neverEdited } from "./covered.ts";

test.each([
  "docs/adr/README.md",
  "docs/ADR/README.md",
  "docs/adr-0001-retries.md",
  "docs/decisions/0001.md",
  "docs/architecture/decisions/0001.md",
  "docs/changelog-2025.md",
  "docs/changelog/README.md",
  "packages/a/CHANGELOG.md",
  "HISTORY.md",
  ".changeset/README.md",
  ".agents/skills/alpha/README.md",
])("%s is never edited", (path) => {
  const vendored = [{ dir: ".agents/skills", names: new Set(["alpha"]) }];
  expect(neverEdited(path, vendored)).not.toBeNull();
});

test.each([
  "docs/address.md",
  "docs/history-of-billing.md",
  "src/decisions/README.md",
  ".agents/skills/local/README.md",
])("%s may be edited", (path) => {
  const vendored = [{ dir: ".agents/skills", names: new Set(["alpha"]) }];
  expect(neverEdited(path, vendored)).toBeNull();
});
