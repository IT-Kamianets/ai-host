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

## Development

```bash
npm test    # builds, then installs a fake agent CLI, runs, updates and removes it
```

## License

MIT
