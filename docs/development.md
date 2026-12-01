# Developing Phoebe

Notes for changing this repository's own toolchain. [`AGENTS.md`](../AGENTS.md)
covers the rest: `vp`, the ready gate, changesets, and the no-comments rule.

## What the formatter leaves alone

`vp check` formats every file in the repository except the paths in
`fmt.ignorePatterns` in [`vite.config.ts`](../vite.config.ts). Something outside
this repository writes each of those files, so a reformat here would be undone
the next time it writes them, or would break a check. Keep all four paths on the
list.

| Path                       | What writes it                                                                                                                                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHANGELOG.md`             | `changeset version`, on the release PR. A two-paragraph changeset comes out as a list with a whitespace-only line in it, which the formatter rewrites, and the next release writes the same shape again. See [`releasing.md`](releasing.md). |
| `.agents/skills/**/*.md`   | The upstream repositories pinned in `skills-lock.json`. A reformat changes a skill's content hash, so `vp run verify-skills` fails, and the next skill bump overwrites the file anyway.                                                      |
| `templates/**`             | `phoebe init`, which copies these files into consumers' repositories. They are shaped for those repositories, and some hold `{{PLACEHOLDER}}` tokens that are not valid code until `init` fills them in.                                     |
| `src/migrations/vendor/**` | `scripts/build-edit-substrate.sh`, which bundles third-party packages into minified files. A reformat makes them differ from what the script produces.                                                                                       |

`lint.ignorePatterns` in the same file leaves out `templates/**` and
`src/migrations/vendor/**` for the same reasons.
