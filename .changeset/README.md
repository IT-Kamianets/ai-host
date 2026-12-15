# Changesets

Every pull request that changes what ships (`src/`, `electron/dist/`, `server/`, `package.json`, `README.md`, `AI.md`, `BREAKING.md` and `LICENSE`) adds a changeset: a file
`.changeset/<topic>.md` with the package, `patch` (fix) or `minor` (feature), and one or two sentences for
apps and servers that use the host. The Release workflow collects them into the pull request "chore(release): publish"; merging that pull
request publishes to npm. See `CONTRIBUTING.md`.
