# Agent Guide: ai-host

`ai-host` is the **Host** package of the IT Kamianets AI Framework (AI ITKP): the desktop app as an agent
host, and a server as one. It installs agent CLIs from npm and runs them, and installs Ollama and its
models, on the user's computer; on a server (`setup.sh`, `ai-host serve`) nginx serves the web app and the
web app sets the site's domain and its HTTPS certificate. It replaced the deprecated Agent Server constructor (`ai-constructor-server`, `@wawjs/ai-server`).

- Package page: https://ai.itkamianets.com/packages/ai-host
- Used by: `ai-constructor-app` and the apps built from it (wawCode app): the Electron build, and the web build when a server host serves it.

Status: 0.2.1 (0.2.1: `cancelPull({ name })` stops a model download and the `pullProgress` event ends with `cancelled: true`; 0.2.0: the server host, `ai-host serve` behind nginx with `setup.sh`, the host key, the agent proxy and the domain with its certificate, and `HostServerClient` for the web app; 0.1.3: npm on Windows gets one quoted command line, so folders with spaces work; 0.1.2: exports the Electron entry, which the platform imports by package path; 0.1.1: `settings` with the values that are not secrets).

## Source map

| File | What it holds |
|---|---|
| `src/definitions.ts` | The plugin API (`AiHostPlugin`) and its types, shared by the web app and Electron. |
| `src/index.ts` | The web entry: `AiHost = registerPlugin('AiHost')`, `hostAvailable()`. |
| `src/host.ts` | `Host` (export `./node`): catalog, install with npm, start and stop agent processes, env, logs, Ollama through `@wawjs/ai-ollama`. |
| `src/server.ts` | `HostServer` (export `./server`): the host API over HTTP on 127.0.0.1 with the host key, `/agents/<name>/` proxied to each agent, events, and the domain (challenge check, then the root helper). |
| `src/cli.ts` | The `ai-host` command: `serve`, `key [--new]`. |
| `src/server-client.ts` | The browser side: `detectServerHost()`, `HostServerClient` (AiHostPlugin over HTTP plus the domain). |
| `server/` | `setup.sh` (installs a server), `ai-host-domain` (the root helper: nginx server block and certbot), the nginx snippets. |
| `src/electron.ts` | The Electron plugin class: one `Host` in the app's user data folder; methods bridged by `@capawesome/capacitor-electron`. |
| `electron/dist/plugin.mjs` | The entry the platform loads (`package.json` `capacitor.electron`). |

## Rules

- All agent logic stays in the agents; the host only installs, starts and configures them with the CLI
  starter's flags (`--serve --port --home --workspaces --token-file --no-setup --cors`). Change the flags
  only together with `ai-constructor-cli` and the agents.
- Agents listen on 127.0.0.1 only; on a server, `ai-host serve` (also on 127.0.0.1) proxies `/agents/<name>/` to them behind nginx.
- On a server the `ai` user may run only `/usr/local/sbin/ai-host-domain` with sudo. Keep that helper small; it checks its arguments again. `setDomain` checks first that the domain leads to this server (`/host/v1/challenge`).
- Test `setup.sh` on a real Ubuntu 24.04 server before release (`AI_HOST_PACKAGE=<tgz>` installs a packed build); a public name such as `<ip-with-dashes>.sslip.io` tests the certificate.
- Tokens and variable values stay on the host (this computer or the server); `agents()` returns
  variable names only, plus the values of `*_PROVIDER`, `*_MODEL` and `OLLAMA_HOST`.
- Every argument that reaches a command is checked first (package, agent, variable and model names): on
  Windows npm runs through a shell.
- Ask the user before installing Ollama or downloading a model (the app does).
- Node.js 24, TypeScript 7, ESM. `npm test` builds and runs `node --test` on `test/*.test.ts` against
  `dist/`, with a fake agent CLI (no network).
- Published to npm only from the release pull request (see "Pull requests and releases").

## Pull requests and releases (agents open them)

Follow `CONTRIBUTING.md`. The owner reviews and merges; agents never merge a pull request, never merge the release
pull request and never tag, publish or create a GitHub release by hand. Published to npm as `@wawjs/ai-host` only
from the release pull request (Changesets, npm trusted publishing over OIDC with provenance).

1. `git switch master && git pull`, then `git switch -c <type>/<topic>` (`fix/`, `feat/`, `docs/`, `chore/`).
2. Make the change with its tests and docs; run `npm test`.
3. Write the changeset by hand as `.changeset/<topic>.md` (`'@wawjs/ai-host': patch|minor` and one or two sentences for
   app developers). `src/`, `electron/dist/`, `server/`, `package.json`, `README.md`, `AI.md`, `BREAKING.md` and `LICENSE` ship; a change to them needs a changeset, or an empty
   one (`npx changeset --empty`) when it ships nothing for users. CI, tests and repository docs need none.
4. Commit in conventional style with a plain message, push the branch, and open the pull request with
   `gh pr create --base master` and a body that follows `.github/PULL_REQUEST_TEMPLATE.md`. Request a Copilot review.
5. Watch CI and fix failures on the branch. The Changeset job fails when shipped files changed without a
   changeset; the Preview job publishes a pkg.pr.new build (never commit its URL).
6. After the owner merges, the Release workflow opens or updates "chore(release): publish". Check its version bump
   and `CHANGELOG.md` entry and tell the owner; merging it releases. `CHANGELOG.md` is written by Changesets, never by hand.
7. Our own `@wawjs/*` packages are `dependencies` at exact versions (owner decision 2026-12-20): never `^`, `~` or `||`, and `.npmrc` has `save-exact=true`. Raise one with `npm install @wawjs/<package>@<version>` in a pull request, after npm serves that version; framework
   libraries are `peerDependencies` with a bounded caret range, never `>=`.

## Writing and commits

- Never use the em dash in any text: code, comments, docs or commit messages.
- Commit messages carry no Co-Authored-By or other AI attribution.
- When the API or status changes, update the site catalog (`ai.itkamianets.com`,
  `src/data/catalog/packages.json`, `src/i18n/ua.json`) and the package docs in webart-work.
