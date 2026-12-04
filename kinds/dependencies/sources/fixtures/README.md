# Recorded Renovate reports

`renovate.test.ts` parses `renovate-report-<version>.json`, where `<version>` is
the `ARG RENOVATE_VERSION` pin in `templates/container/Dockerfile`. When that pin
moves, the test can no longer find its fixture and fails. Record the report again
under the new version's name.

## The scratch repository

The recording runs over a scratch git repository that holds one package file per
manager the source reads:

| File                       | What it declares                                                                                                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`             | `react` `18.2.0` and `lodash` `^4.17.15` in `dependencies`, `typescript` `5.4.5` in `devDependencies`, `fsevents` `2.3.2` in `optionalDependencies`, `react-dom` `^18.2.0` in `peerDependencies`. No lockfile. |
| `crates/core/Cargo.toml`   | `serde` `1.0.150`, with its `crates/core/Cargo.lock` beside it.                                                                                                                                                |
| `requirements.txt`         | `requests==2.31.0`.                                                                                                                                                                                            |
| `Dockerfile`               | `FROM node:22.11.0-bookworm-slim`.                                                                                                                                                                             |
| `.github/workflows/ci.yml` | One job on `ubuntu-24.04` that uses `actions/checkout@v4.1.0` and calls a reusable workflow from `JesusFilm/core` at `main`.                                                                                   |

The current report lists exactly these files and dependencies, so read it to
check a rebuilt scratch repository against the last one.

## Recording

Run on Node 26, from a shell where `$version` is the new pin, `$prefix` and
`$home` are empty scratch directories, and `$config` is a file holding
`RENOVATE_GLOBAL_CONFIG` from `renovate.ts` as JSON. Run it from the scratch
repository:

```sh
npm install -g --prefix "$prefix" "renovate@$version"
env -i PATH="$prefix/bin:$PATH" HOME="$home" LOG_FORMAT=json \
  RENOVATE_CONFIG_FILE="$config" renovate --platform=local \
  --dry-run=lookup --report-type=file \
  --report-path="<this directory>/renovate-report-$version.json"
```

`env -i` leaves only `PATH` and `HOME` in the environment, which matches what the
source passes to Renovate. The flags are the source's own.

On a machine with no compiler npm skips `re2`, and the report's top-level
`problems` then carries a warning about the missing module. The last recording
built `re2`, so its report has no such warning. The tests do not read that
warning, so a recording with or without it passes.

## After recording

1. Delete the old `renovate-report-<old version>.json`.
2. Run `vp test kinds/dependencies/sources/renovate.test.ts`.
3. Check each expectation in the `parseRenovateReport on the recorded report`
   block against what the new report says. A new Renovate can change a version
   it resolves or a skip reason it gives. Update an expectation only when the
   new report is right.
