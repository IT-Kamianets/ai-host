# @wawjs/ai-host

Turns the desktop app of an [IT Kamianets AI Framework](https://ai.itkamianets.com) (AI ITKP) agent app into
an agent host, like a small server on your own computer:

- installs agent CLIs from npm (from the [catalog](https://ai.itkamianets.com/agents.json) or by package
  name) and runs them, each on its own port with its own token, data folder and environment;
- installs [Ollama](https://ollama.com), shows the models that fit this computer and downloads them.

It is a Capacitor plugin with an Electron implementation for
[`@capawesome/capacitor-electron`](https://capawesome.io): the work runs in Electron's main process, and the
web app calls it as `AiHost`. In a browser the plugin is not available and the app connects to agents by
address and token as before.

```bash
npm install @wawjs/ai-host @capacitor/core
```

```ts
import { AiHost, hostAvailable } from '@wawjs/ai-host';
import { AgentClient } from '@wawjs/ai-client';

if (hostAvailable()) {
	const { agents } = await AiHost.catalog();
	const agent = await AiHost.install({ name: 'waw-code' });
	await AiHost.setEnv({ name: 'waw-code', set: { WAW_CODE_PROVIDER: 'ollama' } });
	const running = await AiHost.start({ name: 'waw-code' });
	const client = new AgentClient({ url: running.url, token: running.token });
}
```

`capacitor sync` (the app's `electron:sync`) finds the plugin in the app's dependencies; nothing else is
needed in `electron/main.ts`.

## API

| Method | What it does |
|---|---|
| `status()` | Node.js and npm on this computer, the data folder. |
| `catalog()` | The installable agents (`https://ai.itkamianets.com/agents.json`). |
| `agents()` | Installed agents: version, port, `url`, `token`, running, the variables set (names only), and the values of settings that are not secrets (`*_PROVIDER`, `*_MODEL`, `OLLAMA_HOST`). |
| `install({ name })`, `install({ package, name? })` | `npm install` into the host's folder; the catalog port, or the next free one. |
| `update({ name })` | The newest version; restarts it when it ran. |
| `uninstall({ name, purge? })` | Removes the package; sessions and projects stay unless `purge`. |
| `start`, `stop`, `setAutostart` | Runs the agent; autostart agents start with the app and stop when it quits. |
| `setEnv({ name, set?, unset? })` | Provider, model, API keys and an Ollama on another computer (`WAW_CODE_PROVIDER=ollama`, `OLLAMA_HOST=http://192.168.1.20:11434`, `ANTHROPIC_API_KEY=...`); restarts a running agent. Secret values never come back. |
| `logs({ name })` | The agent's latest output lines. |
| `ollama()` | Installed, running, version, downloaded models and the models that fit this computer. |
| `installOllama()`, `startOllama()` | winget, Homebrew or the official script, then `ollama serve`. Ask the user first. |
| `pullModel({ name })`, `removeModel({ name })` | Downloads in the background with `pullProgress` events. Ask the user first: models are large. |
| `cancelPull({ name })` | Stops a download; a `pullProgress` event with `cancelled: true` ends it. What was already fetched stays, so the next download continues from there. |

Events: `agentsChanged` (an agent started, stopped or changed) and `pullProgress`.

## How agents run

Every agent is started with the [CLI Agent starter](https://github.com/IT-Kamianets/ai-constructor-cli)'s
flags:

```text
<agent> --serve --port <port> --home <data>/agents/<name>/home --workspaces ~/AI/<name>
        --token-file <data>/agents/<name>/token --no-setup --cors capacitor-electron://localhost,...
```

`<data>` is the app's user data folder plus `ai-host`. Agents listen on 127.0.0.1 only; the token stays on
this computer and goes only to the app. Installing needs npm (it comes with
[Node.js](https://nodejs.org)); running uses Node.js 24 when it is installed, else Electron's own Node.

For Node.js without Electron, `@wawjs/ai-host/node` exports the `Host` class that does the work.

## Server

The same host runs on an Ubuntu 24.04 server. nginx serves the web app on the server's IP over HTTP,
and from the web app you install agents and connect the site's domain: the server gets the HTTPS
certificate itself.

```bash
curl -fsSL https://raw.githubusercontent.com/IT-Kamianets/ai-host/master/server/setup.sh | sudo bash
# another web app: ... | sudo bash -s -- --app IT-Kamianets/ai-constructor-app
```

`setup.sh` installs Node.js 24, nginx, certbot and ufw (SSH, HTTP and HTTPS only), adds 1 GB of swap
below 2 GB of memory, installs `@wawjs/ai-host` and runs `ai-host serve` as the `ai-host` service (user
`ai`, data in `/var/lib/ai-host`, project folders in `/srv/ai-host`). It downloads the web app from the
`gh-pages` branch of `--app` (default `WebArtWork/code.webart.work`, the wawCode app) to `/var/www/ai-host`
and prints the host key. Run it again to update ai-host and the web app.

Then open `http://<server IP>/computer`, sign in with the key (`sudo ai-host key` shows it, `--new`
replaces it), install an agent, give it a provider key and set the domain:

1. At the DNS provider, add an A record for the domain with the server's IP (and remove AAAA records that
   point elsewhere).
2. Enter the domain (and, optionally, an email for certificate notices) in the Domain section.
3. The host fetches `http://<domain>/host/v1/challenge` to check that the domain leads to this server, then
   `/usr/local/sbin/ai-host-domain` (the only command the `ai` user may run with sudo) adds a server block
   for it, runs `certbot --nginx --redirect` and the site moves to HTTPS. certbot renews it on its own.

The IP keeps answering over HTTP, so the key and chats travel unencrypted there: use it for testing.

How it fits together:

| Path | Served by |
|---|---|
| `/host/v1/info`, `/host/v1/challenge` | `ai-host serve`, open to everyone. |
| `/host/v1/call/<method>`, `/host/v1/events` | `ai-host serve`, with `Authorization: Bearer <host key>`: every method of the API above, plus `domain()`, `setDomain({ domain, email? })` and `removeDomain()`. |
| `/agents/<name>/...` | Proxied to the agent on 127.0.0.1; the agent checks its own token. Agents' `url` is `/agents/<name>`. |
| everything else | The web app files. |

In the browser, `HostServerClient` (the API over HTTP with the key) and `detectServerHost()` (is this
site served by a server host?) come from `@wawjs/ai-host`; `HostServer` from `@wawjs/ai-host/server`.

## Development

```bash
npm test    # builds, then installs a fake agent CLI, runs, updates and removes it
```

## License

MIT
