---
"phoebe-agent": minor
---

The built-in kinds now give their agents write tools on the engine's MCP server, each bound to the unit's issue or PR. `issues` gets `set_pr_description`, `mark_blocked_by` and `comment_on_unit`. `research` gets `resolve_research`, `mark_blocked_by` and `comment_on_unit`. `reviews` gets `list_review_threads`, `reply_to_review_thread`, `resolve_review_thread` and `finish_review`. `checks` gets `retitle_pr`, `add_pr_label`, `rerun_failed_check`, `file_baseline_failure_issue` and `comment_on_unit`. `conflicts` gets `comment_on_unit` and `file_baseline_failure_issue`.

The tools enforce their own limits. `add_pr_label` refuses Phoebe's control labels. `resolve_research` writes only to an issue labelled `wayfinder:map`, and re-reads the map before and after its edit so it does not overwrite another session's change. `file_baseline_failure_issue` opens one issue per unit. `rerun_failed_check` reruns each workflow run once per unit.

The shipped `issues`, `research`, `reviews`, `checks` and `conflicts` prompts now tell the agent to commit and call these tools instead of running `gh` or `git push`. The engine pushes after the run. For an issue, it opens the PR with the title and body from `set_pr_description` and comments `Addressed by Phoebe: #<pr>` on the issue. For a PR that is already open, it rewrites the PR's title and body to them. `finish_review` takes the place of the summary headings. A prompt you have overridden keeps working: the engine still reads the old markers and headings, and still follows up on a PR the agent opened itself.
