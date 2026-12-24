---
"phoebe-agent": minor
---

The `bench` kind now measures a pull request's changes to `AGENTS.md` and skills. Every trial gets its side's `AGENTS.md` files, `.agents/skills/`, `.claude/skills/` and `skills-lock.json`: the default branch's for `main`, the PR head's for `pr`. They go in as one commit on top of the fixture's base. The trial's diff stats and patch leave that commit out, and so does the patch the judge reads. A PR that changes only those files now gets a bench instead of the "nothing to measure" comment. The comment names the files that differ and says when the PR is behind the default branch on them.

Two things change for existing suites. Each fixture's baseline runs with the default branch's copy of these files, so a fixture whose checks read them can become unstable. Bench does not replay a fixture whose merged PR changed them, and the comment lists it. `phoebe bench report` prints the commit each contender's files came from, saved as `guidanceSha`. `phoebe bench run` and the bench config are unchanged.

Observer PRs that edit `AGENTS.md` or a skill now carry the same hint to add the `phoebe:bench` label that prompt and config PRs do.
