---
"phoebe-agent": minor
---

Phoebe now titles its PRs by the target repository's own title rule instead of always writing `Phoebe: …`. It reads the rule from the default branch: a commitlint config, a semantic-PR-title workflow, a dangerfile that lints `pr.title`, a Conventional Commits rule in `AGENTS.md`, `CLAUDE.md` or a contributing guide, and, when none of those exists, the last 20 merged PR titles. A repository with no rule keeps `Phoebe: …` titles.

Under a Conventional Commits rule, the `issues`, `dependencies` and `checks` prompts get the rule as the new `{{PR_TITLE_RULES}}` placeholder, with the commitlint command that checks a title when the repository has a commitlint config. A `requireScope` input or a `scope-empty` rule makes the prompts ask for a scope. Titles the engine writes follow the rule: `fix(deps)` or `chore(deps)` for dependency bundles, `chore(skills)` for skill updates, `chore(phoebe)` for observer proposals, and `feat` for a feature's integration PR. After an issue run, with or without new commits, the engine checks the PR's title, with the checkout's commitlint when it is installed, and rewrites one that fails.

A pipeline that schedules a janitor kind now runs a title sweep each pass. It retitles any open Phoebe PR whose title breaks the rule and changes nothing else, so PRs opened before this release get fixed titles too. Commit subjects keep the `Phoebe:` prefix unless the repository lints commits in CI. The new `{{COMMIT_RULES}}` and `{{COMMIT_PREFIX}}` placeholders carry that choice into the prompts. The prompts now list recent Phoebe PRs by branch prefix rather than grepping commit messages for `Phoebe`.

`ctx.origin` gains `titleConvention()`, the GitHub client gains `prTitle`, `retitlePr`, `listOwnOpenPrs` and `recentMergedPrTitles`, and the origin hub gains `filesAt(ref)`. A prompt override that uses none of the new placeholders still renders.
