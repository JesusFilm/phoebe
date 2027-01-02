# Dependency updates are three catalog kinds over one candidate contract

Consumers run hosted Renovate today. It opens a PR and stops, it knows nothing
about this repo's changeset gate (the `checks` kind patches its PRs, #655), and
it crashes on `JesusFilm/core`. The consumers also run more than npm: Rust,
Python, Docker and GitHub Actions. The grilling session behind #749
(2026-11-03) asked what a Phoebe-owned dependency bot would be for. The
answer is finishing the upgrade: reading the changelog, fixing what breaks,
satisfying the changeset gate, opening the PR. Detection is table stakes, and
it cannot depend on the one detector that is known to fall over.

So the feature is three catalog kinds, none built in, shipped under
`phoebe-agent/kinds/`. `dependency-updates` and `dependency-security` are
read-only detectors. Their `fetch` checks a window (`every`, one day and one
hour by default) and yields one synthetic unit; their `run` executes every
source concurrently under a per-source timeout, groups what came back, and
files or refreshes issues. `dependencies` is the implementer, an
issue-producer keyed by the `phoebe:dependencies` label with its own prompt
file. All three sit on one contract: a candidate is a manager, a package, a
current and a target version, an update type, a publish date, a dependency
type, an owning workspace package, a list of advisories, and the two inputs
`by-relation` grouping reads, the package's declared peer dependencies and its
source repository URL. The native rows read those two from the installed
package's manifest; a candidate from any other source gets them from the
deps.dev version record. Policy, grouping and filing never learn which source
produced a candidate.

Three sources feed that contract and are unioned. Two candidates are the same
occurrence, and merge, only when manager, package, current version, target,
dependency type and owning workspace package all match; the same package
wanted by two workspace packages stays two candidates, so `by-workspace` can
tell them apart. [ADR 0007](0007-one-package-at-one-target-is-one-bundle-across-managers.md)
drops the manager from that list. The native source is a table of ecosystem rows; a row only
lists direct dependencies with their current version using stock tooling, and
deps.dev answers what is newer and when it shipped while OSV answers what is
vulnerable, with the manager's own audit unioned in where it has one. An agent
fallback, on by default, covers manifests no row understands by writing
candidates to a JSON file that the engine validates. Renovate runs pinned in
the container image, on the local platform, in dry-run, and Phoebe parses its
output. Phoebe hands it no GitHub credential and a global config that
disables the `github-tags`, `github-releases`, `github-release-attachments`,
`github-digest` and `github-runners` datasources, which is what keeps it off
GitHub. The token warning alone does not: it skips tags and releases, but a
reusable-workflow ref still goes to `github-digest`, which posts to
`api.github.com`. The global config is a default, not a lock: a repository's
own `packageRules` merge over it and can re-enable these datasources, and
`github>` presets in a consumer's config still fetch from GitHub without a
token. The cost is that Renovate performs no lookup for a dependency that
uses these datasources, whichever manager found it. The native Actions row
covers GitHub Actions; other dependencies depend on another source, such as
the agent fallback. A source that fails is a log line, and the others'
results stand.

## Considered options

- **Adopt Renovate's PRs.** The `checks` kind already repairs them. Rejected
  because Renovate's crashes stay visible to consumers, its PRs bypass the
  grouping and maturity policy, and the repo carries two bots.
- **Native detection only.** Rejected for v1 because Docker tags are not
  semver and need per-registry clients with their own auth, and because the
  union makes a Renovate crash cost nothing.
- **The agent enumerates.** Rejected as the primary path. Enumeration is where
  a model is slowest, costliest and least reliable; it is kept as the
  fallback for ecosystems the table does not know.
- **A sixth built-in kind for the implementer.** Built-ins are scheduled by
  default and every scheduled kind's prompt must exist at boot, so the upgrade
  would fail every consumer who never asked for a dependency bot. Instead the
  sweeps generalise: a kind declares what its units are keyed by and
  `sweep-scope.ts` reads that instead of the five names.
- **Dependabot alerts as the security source.** Needs a new permission on
  both auth arms, the App docs, the console's PAT URL and every install.
  Deferred to the webhook trigger, which needs it anyway. The package
  manager's audit plus OSV reads the same advisory database today.
- **A top-level `dependencies` config block.** The shared settings are two
  lists and a label. Per-kind options duplicate a few lines and need no schema
  or console change.

## Consequences

- Maturity is release age per update type (patch 3 days, minor 7, major 14).
  Security has a `minSeverity` threshold, default high; an advisory over it
  with a fixed version files a routed issue, including a pnpm override for a
  transitive package; one with no fix files a tracking issue with the
  `security` label and no routing label; one under it folds into the normal
  bundle and skips the wait for that package alone.
  [ADR 0005](0005-security-relevance-is-asked-where-the-fix-costs-something.md)
  amends the threshold, the tracking issues and the grouping.
- Grouping is a strategy enum (`individual`, `all`, `by-dependency-type`,
  `by-workspace`, `by-relation`) with pattern overrides. Defaults: production
  `by-relation`, development `all`, security `individual`, majors individual
  unless `majors: "follow-strategy"`. A bundle never spans two ecosystems,
  except that [ADR 0007](0007-one-package-at-one-target-is-one-bundle-across-managers.md)
  puts one package at one target in one bundle whatever the manager.
  Open dependency PRs are capped at 5. Nothing auto-merges.
- State lives in GitHub. An HTML marker in each issue carries the bundle key
  and a fingerprint of the package, version and advisory-id set. Same
  fingerprint, leave the issue; new fingerprint, update the body and comment.
  The veto is per row. When an issue is closed without a merged PR, each row
  it listed (a package in a workspace, moving to a target) stays out of every
  bundle until that package's target moves or the row gains an advisory the
  issue did not list. The rest of the bundle files without those rows, and a
  bundle left with none files nothing.
  A whole-bundle veto failed under the default `all` grouping for development
  dependencies (#861): any package joining the bundle moved its fingerprint
  and brought the declined bumps back. Nothing on the tracker shows a row held
  this way, so the scan log names each one and the issue that vetoed it. A
  closed issue whose body has no table to read still vetoes its fingerprint.
  A bump the
  implementer had to drop is re-filed on its own and stops after two failures
  per package-version. Window state was in memory at first, so every boot re-ran
  detection. It is now saved in the pipeline's state directory (#1398), so only
  a scan that a restart stopped partway runs again, and it files nothing new.
- Applying the routing label is a standing config decision, as it is for the
  Sentry kind's `applyReadyLabel`. `preparing-work.md` gains that sentence.
- The container image grows by a pinned Renovate, about 460 MB, and the
  templates `init` scaffolds change with it. Renovate's `engines` field does
  not accept the image's Node 26, so its global config remaps the version
  check to a warning, and `re2` is compiled in a builder stage because its
  Node 26 prebuilt needs a newer glibc than bookworm has. Renovate on its own
  Node 24 also passed and is the fallback. A run on `JesusFilm/core` takes
  about a minute and 3 GiB of memory.
- The Renovate spike (`docs/research/renovate-extraction-spike.md`) passed
  with that install, so the Renovate source ships enabled and Docker rides it
  in v1. Renovate reports no release date for most Docker tags, so the
  candidate contract needs a rule for a candidate without one.
- deps.dev and OSV publish no rate limits and returned no 429s on a full pass
  over `JesusFilm/core`: 332 deps.dev requests and one OSV batch for direct
  dependencies, five batches for the whole lockfile.
- Hosted Renovate and `renovate.json` stay on this repo for now. Phoebe does
  not run here continuously, and a bot that only runs sometimes is not yet a
  replacement. Since 2026-11-12 (#831) hosted Renovate waits for approval. It
  still scans and keeps the Dependency Dashboard current, but it opens a PR
  only when someone ticks that update's box. The two bots had filed the same
  js-yaml bump twice and kept bumping each other's pins. The `overrides` in
  `pnpm-workspace.yaml` and all security PRs belong to Phoebe, so
  `renovate.json` disables Renovate on override entries and turns its
  vulnerability alerts off, since Renovate's security PRs skip approval. This has
  two costs. With the dogfood down, nothing opens a security PR on this repo
  until someone looks. And a ticked box can still duplicate a bundle Phoebe
  already filed, so check the open `phoebe:dependencies` issues before
  ticking.
