---
"phoebe-agent": minor
---

A tenant can have Phoebe send an HTTP `POST` to a URL when a unit needs a person. Add a `notice` block to the config and set `PHOEBE_NOTICE_URL`. Phoebe then sends one notice when a unit pauses on a question, when it puts `phoebe:blocked` on an issue or pull request, and when it quarantines a unit. The JSON body names the unit and links Phoebe's comment. It carries the question, or the reason in the words of that comment. `events` picks which of the three to send, and `urlEnv` and `secretEnv` rename the two variables.

With `PHOEBE_NOTICE_SECRET` set, each request has an `X-Phoebe-Signature-256` header in the scheme GitHub signs webhooks with. The URL has to be `https`. Phoebe tries up to three times on a network error, a `429` or a `5xx`, beside its other work, and a receiver that is down changes nothing about a unit. Neither value appears in a log, in `phoebe config` or in the deployment report, and `phoebe secret set` takes both. A solo deployment that would rather keep them in its `.env` needs the two variables forwarded in `container/compose.yml`, which `phoebe init` now does for a new one.

`phoebe notice test` sends one sample notice and prints the status that came back. `phoebe doctor` fails when the block is there and the URL cannot be used. With no `notice` block nothing changes.
