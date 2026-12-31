---
"phoebe-agent": minor
---

`phoebe start` now builds an image for each tenant that sets `container`. It downloads the tenant's default branch into a temporary folder, builds the Dockerfile from there, and adds the runner and the provider CLIs from the deployment's image. It never uses your checkout or another branch. A later start builds the image again when it is missing, or when its Dockerfile, the deployment's image or the installed Phoebe changed. `--build` always builds it. If one tenant's build fails, the deployment and the other tenants are not affected. The command names the failure and exits with 1.

The runner now refuses to start in an image without git, `bash` or CA certificates, and on a system it does not support, such as Alpine. It says what to install.

`container` is still not ready for use. Nothing runs the image yet, and a tenant that sets the block starts no units.
