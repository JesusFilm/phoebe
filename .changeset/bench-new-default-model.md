---
"phoebe-agent": minor
---

The `bench` kind can now bench the engine's default model when a release changes it. Set `benchNewDefault: true` (or `PHOEBE_BENCH_BENCH_NEW_DEFAULT=true`), and a new engine default for the `issues` provider starts one bench of that model against the model `issues` ran on before. The kind files the comparison as an issue in your repository, with no label, and says how to keep or change the model.

The option is off by default, and labelled PRs are still benched first. The first cycle with it on only records the current models, so turn it on before the release you want measured. The kind benches each pair of models once. The change stays pending through a restart, a spend hold or a failed bench until its issue is filed.
