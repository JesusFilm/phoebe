---
"phoebe-agent": minor
---

A pull request from the `issues` kind can now open with a review tour: a short list of the places to read first, each linked to its file and line with a note on what was decided there. `set_pr_description` takes an optional `tour` of up to 8 stops, and the shipped `issues` prompt asks for one. The engine links the stops at the commit it pushed and names that commit in the `Review tour` section. It drops a stop on a file the pull request does not change, or on a line the file does not have, and logs why.

A later description on the same issue replaces the section, or removes it when it has no tour. A prompt you have overridden keeps working and produces no section until it asks for a `tour`.
