---
"phoebe-agent": minor
---

The `observer` kind has a new `bench` option, off by default. With `bench: true`, the observer adds the `phoebe:bench` label to each PR proposal it opens, and the PR body says that the observer requested a bench. It creates the label when the repository has none. If it cannot add the label, it comments on the PR asking a person to add it. The option is refused when no pipeline declares the `bench` kind and when the observer's `mode` is `"issues"`. One observer run can start up to `maxProposals` benches, so set a spend ceiling on the bench pipeline before you turn it on.

The observer also no longer flags a unit that was abandoned on one of its own PR proposals, such as a bench cut off by an engine restart.
