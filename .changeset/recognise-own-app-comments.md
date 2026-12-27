---
"phoebe-agent": patch
---

Phoebe running as a GitHub App now recognises its own comments. GitHub writes the App's login as `slug[bot]` over REST, `slug` over GraphQL and `app/slug` in `gh` listings, and the engine compared them as if they were one form. It therefore took its own comments for someone else's, so a ticket that kept ending without a PR was never quarantined, and a run's blocked marker was never read. A PR's review replies from the App also counted as new review activity. Every author login the engine reads is now in the REST form, but only when GitHub marks the author as a bot, so a person whose username equals the App's slug is still a person. A custom kind that reads `authorLogin` from `ctx.github` sees `slug[bot]` for a bot too. With a personal access token Phoebe recognises its own comments as before. The one change there is that a bot's review replies on its own PR no longer count as new review activity.

A unit whose thread refuses comments is now quarantined after one bad run. GitHub refuses comments on a locked conversation and on an issue that has reached 2500 comments. The run count is kept in the comments, so until now such a ticket could never be quarantined and was worked without end. Someone has to remove `phoebe:quarantined` by hand to bring it back. An automatic release now also checks that the escalation comment is newer than the label, so a comment left from an earlier quarantine no longer lifts a later one.

The stranded-unit sweep no longer counts a run that was already counted when its unit settled, so `maxUnproductiveRuns` of 3 again means three runs.
