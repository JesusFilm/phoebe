# Catalog kinds for bundle size and query performance

Phoebe's catalog does not ship a kind that flags bundle size or query performance regressions.

## Why this is out of scope

A catalog kind has to work for any repository that declares it. The kinds that ship today read a source every tenant has in the same shape: GitHub issues and pull requests, Sentry events, Renovate's output, a skill lock file, Phoebe's own unit history.

Bundle size and query time have no such source. What counts as the bundle, how it is built, where the numbers are kept between runs, which queries matter and against what data are all decisions a repository makes for itself. A catalog kind would either hardcode one stack or grow an options block as large as the measurement it wraps.

The repository that can measure these things already has what it needs. A custom kind declared under `kinds.<name>` gets the same contract the catalog kinds use: `fetch`, `select` and `run`, a scratch or worktree workspace, the agent helpers and the unit tools. It can run the tenant's own measurement and file a ticket or open a pull request when a number moves. The work kinds doc covers this under "Writing your own kind".

A change in direction would need a measurement source that most tenants share, such as a CI artifact format Phoebe could read without knowing the stack.

## Prior requests

- #1090: "Add spec-to-DAG planning, cross-repo features, and new proactive work kinds" (the bundle size and query performance part)
