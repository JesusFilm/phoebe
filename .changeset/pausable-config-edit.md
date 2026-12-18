---
"phoebe-agent": patch
---

`phoebe config set` now accepts a work kind's `pausable` setting, a second `ask_human` call in one batch is refused, and a custom `ask_human` tool is only rejected when the built-in is offered.
