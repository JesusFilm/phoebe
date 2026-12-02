# One package at one target is one bundle across managers

The `dependency-updates` scan of this repo on 2026-11-30 filed pnpm 12.23.0
three times: #1014 under `dockerfile`, #1016 under `npm` and #1017 under
`regex`. `package.json` pins pnpm in `packageManager`, and the dogfood image
pins the same version in `ARG PNPM_VERSION`. Renovate's custom `regex`
manager reported that `ARG`, and a second source reported it again under
`dockerfile`. `src/container-image.test.ts` fails when the two pins differ, so no one of the
three PRs could pass alone. This record amends two rules of
[ADR 0003](0003-dependency-updates-are-three-kinds-over-one-candidate-contract.md).

**The manager is not part of an occurrence.** Two candidates merge when
package, current version, target, dependency type and owning workspace package
match. The workspace is a file path, so two managers naming one line are two
sources reporting one edit. The merged candidate keeps the name of the first
source, in order of trust.

**A package at one target joins one bundle, whatever the managers.** After
grouping, every copy under another manager moves into the bundle of the lead
copy. The lead copy is under the manager with the most candidates in the scan,
so the bundle key stays on the repo's main ecosystem when a source that
reports the other copy comes and goes. Copies under the lead manager stay
where the strategy put them, so `by-workspace` still splits them. Filing keys
vetoes and holds by package, workspace and target, without the manager, so a
row that changes managers between scans is still held by the issue that lists
it.

## Considered options

- **Hold duplicates at filing.** Smaller, but the one ticket that survives
  lists one file, and its PR fails the pin test.
- **Merge only the same file under two managers.** Fixes the `regex` and
  `dockerfile` duplicate but keeps `package.json` and the Dockerfile in
  separate PRs.

## Consequences

- A bundle can hold rows under several managers. Its `manager` is the lead
  copy's, and the bundle key uses it.
- Two ecosystems that use one package name for different software, at the same
  target version, land in one PR. That is rare and costs nothing but a larger
  PR.
- An open issue filed before this change is not refreshed to add the rows it
  lacks, because the fingerprint covers package and target only. Close the
  duplicates by hand, after removing their markers so they do not veto the
  rows.
- `dependency-security` still bundles per manager.
