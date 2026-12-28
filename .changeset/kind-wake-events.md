---
"phoebe-agent": minor
---

A work kind can now say which GitHub events wake its pipeline. Set `wakeEvents` on the definition, for example `["issues", "issue_comment"]`, or `[]` to keep the kind on its poll interval. The kinds Phoebe ships all set it: `sentry`, `observer`, `flaky-tests`, `doc-updates`, `skill-updates`, `dependency-updates` and `dependency-security` no longer wake on any event, `dependencies` and `plan` wake on `issues` and `issue_comment`, and `bench` wakes on `pull_request`. Before this, each of them woke on every event for its repository, so a busy repository could wake a Sentry pipeline once per `wake.minIntervalMs`. The built-in kinds wake on the same events as before. A custom kind without `wakeEvents` still wakes on every event. The filter needs both the bootstrapper and the engine from this release; with either one older, pipelines wake as they did.
