// The Electron implementation of the AiHost plugin, loaded by @capawesome/capacitor-electron in the
// main process (electron/dist/plugin.mjs re-exports it). Each method takes one options object, like
// every Capacitor plugin method.
import electron from 'electron';
import { join } from 'node:path';
import { Host } from './host.js';

interface PluginContext {
	config: unknown;
	notifyListeners: (eventName: string, data?: unknown, options?: { retain?: boolean }) => void;
}

/** The desktop app's own origin and, in development, the dev server's, so agents answer the app. */
function appOrigins(): string[] {
	const origins = ['capacitor-electron://localhost', 'http://localhost:4200'];
	const dev = process.env['CAPACITOR_ELECTRON_DEV_SERVER_URL'] ?? process.env['CAP_DEV_SERVER_URL'];
	if (dev) {
		try {
			origins.push(new URL(dev).origin);
		} catch {
			// Not a URL: ignored.
		}
	}
	return [...new Set(origins)];
}

export class AiHost {
	static __capacitorElectronPlugin = {
		name: 'AiHost',
		methods: [
			'status',
			'catalog',
			'agents',
			'install',
			'update',
			'uninstall',
			'start',
			'stop',
			'setAutostart',
			'setEnv',
			'logs',
			'ollama',
			'installOllama',
			'startOllama',
			'pullModel',
			'cancelPull',
			'removeModel',
		],
	};

	private readonly host: Host;

	constructor(private readonly context: PluginContext) {
		const { app } = electron;
		this.host = new Host({
			root: join(app.getPath('userData'), 'ai-host'),
			corsOrigins: appOrigins(),
			onChange: () => this.context.notifyListeners('agentsChanged', {}),
		});
		app.on('before-quit', () => this.host.stopAll());
	}

	/** Starts the autostart agents in the background, so the window does not wait for them. */
	async load(): Promise<void> {
		void this.host.startAutostart();
	}

	status() {
		return this.host.status();
	}
	async catalog() {
		return { agents: await this.host.catalog() };
	}
	async agents() {
		return { agents: await this.host.list() };
	}
	install(options: { name?: string; package?: string }) {
		return this.host.add(options ?? {});
	}
	update(options: { name: string }) {
		return this.host.update(options.name);
	}
	async uninstall(options: { name: string; purge?: boolean }) {
		await this.host.remove(options.name, options.purge === true);
	}
	start(options: { name: string }) {
		return this.host.start(options.name);
	}
	stop(options: { name: string }) {
		return this.host.stop(options.name);
	}
	setAutostart(options: { name: string; autostart: boolean }) {
		return this.host.setAutostart(options.name, options.autostart === true);
	}
	setEnv(options: { name: string; set?: Record<string, string>; unset?: string[] }) {
		return this.host.setEnv(options.name, options.set ?? {}, options.unset ?? []);
	}
	async logs(options: { name: string }) {
		return { lines: this.host.logLines(options.name) };
	}
	ollama() {
		return this.host.ollama();
	}
	installOllama() {
		return this.host.installOllama();
	}
	startOllama() {
		return this.host.startOllama();
	}
	/** Returns at once; progress and the end arrive as pullProgress events. */
	async pullModel(options: { name: string }) {
		void this.host.pullModel(options.name, (event) => this.context.notifyListeners('pullProgress', event));
	}
	/** The end arrives as a pullProgress event with `cancelled: true`. */
	async cancelPull(options: { name: string }) {
		this.host.cancelPull(options.name);
	}
	removeModel(options: { name: string }) {
		return this.host.removeModel(options.name);
	}
}
