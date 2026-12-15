# AI usage guide for @wawjs/ai-host

Context for Codex, Claude Code, Cursor and other coding agents in a project that depends on `@wawjs/ai-host`.

## What it is

The agent host of the IT Kamianets AI Framework. It installs agent CLIs from npm, runs them (each on its own port,
token, data folder and environment) and installs Ollama and its models. It runs in two places:

- the desktop app: a Capacitor plugin (`AiHost`) with an Electron implementation for
  `@capawesome/capacitor-electron`;
- a server (Ubuntu 24.04): `ai-host serve` behind nginx, set up by `server/setup.sh`, with the domain and its HTTPS
  certificate set from the web app.

## Agent instructions

Copy these notes into the project's `AGENTS.md` or `CLAUDE.md`:

```md
- This project uses `@wawjs/ai-host`. In the web app import `AiHost`, `hostAvailable` and `HostServerClient` from
  `@wawjs/ai-host`. Check `hostAvailable()` before using `AiHost`; in a browser the plugin is not there.
- On a server, `detectServerHost()` tells whether the page is served by an `ai-host` server; then use
  `new HostServerClient(() => key)` (same methods as `AiHost`, plus the domain). The host key comes from
  `sudo ai-host key`.
- Connect to an installed agent with `@wawjs/ai-client`: `new AgentClient({ url: agent.url, token: agent.token })`.
- Ask the user before `installOllama()` and before `pullModel()` (models are large).
- Never show or store secrets: `agents()` returns variable names only, plus the values of `*_PROVIDER`, `*_MODEL`
  and `OLLAMA_HOST`; tokens and API keys stay on the host.
- Node code (no Electron) imports `Host` from `@wawjs/ai-host/node`; the server from `@wawjs/ai-host/server`.
- Agents are started with the CLI starter's flags (`--serve --port --home --workspaces --token-file --no-setup
  --cors`). Change them only together with `ai-constructor-cli` and the agents.
```

## Public API

- `@wawjs/ai-host`: `AiHost` (plugin), `hostAvailable()`, `detectServerHost()`, `HostServerClient`,
  `HostServerError`, and the types of `definitions.ts` (`AiHostPlugin`, `HostAgent`, `CatalogAgent`, `HostStatus`,
  `OllamaState`, `PullProgressEvent`, `DomainState`, `ServerInfo`).
- `AiHostPlugin` methods: `status`, `catalog`, `agents`, `install`, `update`, `uninstall`, `start`, `stop`,
  `setAutostart`, `setEnv`, `logs`, `ollama`, `installOllama`, `startOllama`, `pullModel`, `cancelPull`,
  `removeModel`, and the events `pullProgress` and `agentsChanged`.
- `@wawjs/ai-host/node`: `Host`, `HostError`, `freePort`, `quoteWindowsArg`, `CATALOG_URL`.
- `@wawjs/ai-host/server`: `HostServer`, `DOMAIN_HELPER`.
- Command `ai-host`: `serve`, `key [--new]`.

## Traps

- Agents listen on 127.0.0.1 only; on a server they are reached through `/agents/<name>/` of the host.
- Every argument that reaches a command (package, agent, variable and model names) is validated first, because npm
  runs through a shell on Windows. Keep that when you add a method.
- On a server the `ai` user may run only `/usr/local/sbin/ai-host-domain` with sudo; keep the helper small.
  `setDomain` first checks that the domain leads to this server.
- `cancelPull` ends the download with a `pullProgress` event that has `cancelled: true` and no `error`; what was
  downloaded stays.
- `@capacitor/core` is a peer dependency (7, 8 or 9) that the app installs once.
- Test `server/setup.sh` on a real Ubuntu 24.04 server before a release.
