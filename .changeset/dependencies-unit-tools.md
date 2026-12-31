---
"phoebe-agent": minor
---

Agents of the `dependencies` catalog kind no longer get a GitHub token. The agent commits, then calls `set_pr_description`. The engine pushes and opens the pull request with the ticket's dependency marker in its body, then comments on the ticket. When every bump is dropped, or the repository is not affected by an advisory, the agent parks the ticket with `mark_blocked`. A tenant with a `container` block can now schedule the kind.

`set_pr_description` takes an optional `labels` list, which the engine adds to the pull request. The shipped `dependencies` prompt uses it when a repository asks for a label such as `skip-changeset` in place of a changeset.

If your own `dependencies` prompt still tells the agent to run `gh` or `git push`, those commands now fail. Move it to the unit tools the shipped prompt names, or set `legacyAgentGitHubToken: true` in `phoebe.config.ts` until you have.
