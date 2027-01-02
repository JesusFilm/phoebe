---
"phoebe-agent": patch
---

On Windows, `phoebe start` now passes `ProgramFiles` to the Dev Containers CLI when it builds a tenant's `devcontainer.json`. Docker for Windows looks there for Buildx. Without the variable it could not find Buildx and used its deprecated legacy builder.
