---
"phoebe-agent": minor
---

Setup now asks for **Actions: Read and write**, where it used to ask for Read-only. The `checks` kind re-runs the failed jobs of a check that looks flaky, and GitHub refuses that to a token with read access. The console's token link, the App manifest, the permission tables and the scaffolded `.env.example` all ask for write.

Nothing changes on an existing token or App until you change it:

- **Fine-grained token:** edit it on GitHub and set Actions to Read and write. An org-owned token may need an org owner's approval.
- **GitHub App:** set Actions to Read and write in the App's settings, then have each installation approve the change. An installation that has not approved it keeps working with read access.

Write access also lets the token cancel runs, delete logs and start manual workflows. GitHub has no narrower permission for re-runs. You can stay on Read-only and lose only the flaky re-runs. The token check in the console and `scripts/verify-tenant-token.mjs` pass such a token, `--check` included, with a note that flaky re-runs are off. In `--json`, that grant's `state` is `limited`.

When GitHub refuses a re-run for lack of permission, `rerun_failed_check` now says that nothing was re-run and gives the URL of the workflow run. A call GitHub did not accept no longer uses up the one re-run per workflow run. The shipped `checks` prompt tells the agent to call the tool first, comment once it has the answer, and ask a person to re-run the jobs when the token cannot. If you override `checks-prompt.md`, copy step 7 from the shipped one.
