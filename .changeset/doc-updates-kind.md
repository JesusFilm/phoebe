---
"phoebe-agent": minor
---

A new opt-in catalog kind, `doc-updates`, corrects docs that merged code has made false. Declare it with `path: "phoebe-agent/kinds/doc-updates"`. Once per `every` (default `"7d"`) it reads what merged into the default branch since its last run and opens one pull request with the corrections. The body names the merge and the code behind each one. An edit without that proof is reverted, and so is any edit outside the covered files. The kind never merges, and closing its pull request unmerged turns the corrections down.

By default it covers every `AGENTS.md`, `CLAUDE.md`, `GLOSSARY.md`, `GLOSSARY-MAP.md`, `CONTEXT.md` and `README.md`, and the Markdown files directly in `docs/`. Set `paths` to choose others. ADRs, vendored skills, changelogs and changesets are never edited. A written rule that merged code breaks is not changed. It is listed in the pull request under "Needs a decision". The other options are `lookback` (`"14d"`), `maxMerges` (`50`) and `labels`.
