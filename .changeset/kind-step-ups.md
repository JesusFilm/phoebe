---
"phoebe-agent": minor
---

A work kind can use a stronger model on a retry. `stepUps` in a kind's block lists the provider, model and effort for the runs that follow an unproductive, failed or timed-out run of the same unit: the first entry after one bad run, the second after two, and the last for every run past the end. The comment that counts a bad run names the next run's settings when they change, and the unit record holds the entry's number in `stepUp`. The provider-key check covers every provider the entries name. `phoebe doctor` warns about an entry that quarantine keeps from ever running, and about fields a per-kind environment name silences.

A paused unit now resumes on the provider, model and effort it paused on, even when the config changed while it waited.
