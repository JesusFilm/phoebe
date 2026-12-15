---
"phoebe-agent": patch
---

A `fast-exit` crash report now says why the engine child died. The bootstrapper keeps the last 40 lines (at most 8 KiB) of each engine child's `stderr` until the child has run for 60 seconds. When a child exits non-zero before then, the report's message ends with the line that names the cause, `extra.stderr` holds the tail, and Sentry groups the event by that line, so different startup failures open different issues. Secrets the bootstrapper holds, including each tenant's `.env` and secret store, are replaced with `[redacted]` before sending, tenant paths and the tenant's slug become `<tenant>`, and the mounted config directory becomes `<config>`.
