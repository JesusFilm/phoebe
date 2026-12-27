# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.

## Labels Phoebe also reads

Two of these names are also Phoebe config defaults on this repo. The meanings line up, so triage applies them as-is.

- `ready-for-agent` is Phoebe's `readyLabel`. Applying it queues the issue for the `issues` kind, so apply it only once the agent brief is posted.
- `ready-for-human` is Phoebe's `prOptOutLabel`. On a PR it takes the PR out of every Phoebe scan. On an issue Phoebe ignores it.

`triaged` is not a triage state. The `sentry` and `flaky-tests` kinds apply it when they have located a cause, and a person flips it to `ready-for-agent`. Leave it alone during triage.
