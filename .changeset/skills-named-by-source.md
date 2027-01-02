---
"phoebe-agent": patch
---

A dependency scan now gives each skill in `skills-lock.json` one package name, its entry's `source`. Before, the agent sometimes answered with the entry's key and sometimes with its source, so Phoebe filed an issue and opened a PR under each name. Skills from one source that move to the same commit are now one row. An open issue that lists a skill under its key still holds it, and a closed, unmerged one still vetoes that target.

If `ignore` or `grouping.groups` names a skill by its key, change the pattern to the skill's source, such as `pbakaus/impeccable`.
