---
"phoebe-agent": minor
---

A paused unit now asks its question on GitHub, and a reply there answers it. When a unit on an issue or PR pauses, the engine labels it `phoebe:paused` and posts the question as a comment, with the context, numbered choices, the question count and when it expires. Each pass reads the thread: the first comment after the question from an owner, member or collaborator of the repository, or from a handle in the new `pauseAnswerAuthors` setting, takes the label off and resumes the unit with that reply ahead of new work. Comments from anyone else, from bots or from Phoebe itself are logged and passed over. Closing the issue or PR, or removing `phoebe:paused` by hand, drops the paused work without resuming it.
