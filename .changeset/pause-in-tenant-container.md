---
"phoebe-agent": minor
---

A unit in a tenant's own container can now pause on a question and resume once a person answers. Nothing starts such a container yet, and a tenant that sets `container` still starts no units.

The paused work goes to a private ref in the engine's clone of the repository. The agent's session goes to a file next to the paused unit's state. Both survive a rebuilt container. The answer resumes the session in a new clone.

A fresh run with the question, the answer and a summary of the work takes over in these cases:

- The session cannot be copied out of the container or back into it. Copying needs `tar` in the tenant's image.
- The session is larger than 128 MB.
- The tenant added or removed its `container` block while the unit was paused.

If the paused work cannot be saved, the unit fails and its clone stays in the container.
