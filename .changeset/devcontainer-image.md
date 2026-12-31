---
"phoebe-agent": minor
---

A tenant's `container` block can now name a `devcontainer.json` in place of a Dockerfile: `container: { devcontainer: ".devcontainer/devcontainer.json" }`. `phoebe start` builds it with the official Dev Containers CLI, version 0.93.0, which it runs with `npx`.

- **What it uses.** `image`, `build`, `features` and `containerEnv`. A change to the file, its Dockerfile or its lock file builds the image again.
- **What it ignores.** None of the file's commands run. Each build lists the fields that had no effect, apart from those only an editor reads.
- **What it refuses.** `build.options`, `dockerComposeFile` and paths outside the repository. The message names the field and the fix.
- **Your variables.** The CLI gets only the variables that Docker needs, and `${localEnv:NAME}` reads as empty, so a repository cannot copy your tokens into an image.

Units in a tenant's own container now also get the variables that the image sets with `ENV`. Before, they got only its `PATH`.
