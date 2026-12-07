// The web app's side of a server host (ai-host serve behind nginx): the AiHostPlugin API over HTTP on
// the site's own origin, signed in with the host key. No Node.js here: it runs in the browser.
import type { AiHostPlugin, DomainState, PullProgressEvent, ServerInfo } from './definitions.js';

/** An error from the server host, with its code (unauthorized, bad_request, not_found, ...). */
export class HostServerError extends Error {
	override readonly name = 'HostServerError';
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

/**
 * The server host this page is served by, or null (a desktop app, GitHub Pages, a dev server). Asks
 * GET /host/v1/info, which needs no key.
 */
export async function detectServerHost(base = '', fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a)): Promise<ServerInfo | null> {
	try {
		const response = await fetchImpl(`${base}/host/v1/info`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
		if (!response.ok || !(response.headers.get('content-type') ?? '').includes('json')) return null;
		const info = (await response.json()) as Partial<ServerInfo>;
		return info.host === 'ai-host' ? (info as ServerInfo) : null;
	} catch {
		return null;
	}
}

type Listener = (data: never) => void;

/** AiHostPlugin over HTTP, plus the server's domain. Agent addresses it returns are paths on this site (/agents/<name>). */
export class HostServerClient implements AiHostPlugin {
	private readonly listeners = new Map<string, Set<Listener>>();
	private events?: AbortController;

	constructor(
		/** The host key (`sudo ai-host key`). */
		private readonly key: () => string | null,
		private readonly base = '',
		private readonly fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
	) {}

	private async call<T>(method: string, options: object = {}): Promise<T> {
		const response = await this.fetchImpl(`${this.base}/host/v1/call/${method}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key() ?? ''}` },
			body: JSON.stringify(options),
		});
		const body = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
		if (!response.ok) {
			throw new HostServerError(response.status, body.error?.code ?? 'error', body.error?.message ?? `The server answered ${response.status}.`);
		}
		return body as T;
	}

	/** True when the key works. */
	async checkKey(): Promise<boolean> {
		try {
			await this.call('status');
			return true;
		} catch (error) {
			if (error instanceof HostServerError && error.status === 401) return false;
			throw error;
		}
	}

	status() {
		return this.call<Awaited<ReturnType<AiHostPlugin['status']>>>('status');
	}
	catalog() {
		return this.call<Awaited<ReturnType<AiHostPlugin['catalog']>>>('catalog');
	}
	agents() {
		return this.call<Awaited<ReturnType<AiHostPlugin['agents']>>>('agents');
	}
	install(options: { name?: string; package?: string }) {
		return this.call<Awaited<ReturnType<AiHostPlugin['install']>>>('install', options);
	}
	update(options: { name: string }) {
		return this.call<Awaited<ReturnType<AiHostPlugin['update']>>>('update', options);
	}
	async uninstall(options: { name: string; purge?: boolean }) {
		await this.call('uninstall', options);
	}
	start(options: { name: string }) {
		return this.call<Awaited<ReturnType<AiHostPlugin['start']>>>('start', options);
	}
	stop(options: { name: string }) {
		return this.call<Awaited<ReturnType<AiHostPlugin['stop']>>>('stop', options);
	}
	setAutostart(options: { name: string; autostart: boolean }) {
		return this.call<Awaited<ReturnType<AiHostPlugin['setAutostart']>>>('setAutostart', options);
	}
	setEnv(options: { name: string; set?: Record<string, string>; unset?: string[] }) {
		return this.call<Awaited<ReturnType<AiHostPlugin['setEnv']>>>('setEnv', options);
	}
	logs(options: { name: string }) {
		return this.call<{ lines: string[] }>('logs', options);
	}
	ollama() {
		return this.call<Awaited<ReturnType<AiHostPlugin['ollama']>>>('ollama');
	}
	installOllama() {
		return this.call<Awaited<ReturnType<AiHostPlugin['installOllama']>>>('installOllama');
	}
	startOllama() {
		return this.call<Awaited<ReturnType<AiHostPlugin['startOllama']>>>('startOllama');
	}
	async pullModel(options: { name: string }) {
		await this.call('pullModel', options);
	}
	async cancelPull(options: { name: string }) {
		await this.call('cancelPull', options);
	}
	removeModel(options: { name: string }) {
		return this.call<Awaited<ReturnType<AiHostPlugin['removeModel']>>>('removeModel', options);
	}

	/** The site's domain and the addresses that work. */
	domain() {
		return this.call<DomainState>('domain');
	}
	/** Checks that the domain points here, adds it to nginx and gets an HTTPS certificate (up to a few minutes). */
	setDomain(options: { domain: string; email?: string }) {
		return this.call<DomainState>('setDomain', options);
	}
	removeDomain() {
		return this.call<DomainState>('removeDomain');
	}

	addListener(event: 'pullProgress', listener: (event: PullProgressEvent) => void): Promise<{ remove: () => Promise<void> }>;
	addListener(event: 'agentsChanged', listener: () => void): Promise<{ remove: () => Promise<void> }>;
	async addListener(event: string, listener: (data: never) => void): Promise<{ remove: () => Promise<void> }> {
		const set = this.listeners.get(event) ?? new Set();
		set.add(listener);
		this.listeners.set(event, set);
		this.connectEvents();
		return {
			remove: async () => {
				set.delete(listener);
			},
		};
	}

	/** Stops the event stream. */
	close(): void {
		this.events?.abort();
		this.events = undefined;
	}

	/** Reads GET /host/v1/events (server-sent events with the key in the header) and reconnects after a drop. */
	private connectEvents(): void {
		if (this.events) return;
		const controller = new AbortController();
		this.events = controller;
		const run = async () => {
			while (!controller.signal.aborted) {
				try {
					const response = await this.fetchImpl(`${this.base}/host/v1/events`, {
						headers: { authorization: `Bearer ${this.key() ?? ''}`, accept: 'text/event-stream' },
						signal: controller.signal,
					});
					if (response.ok && response.body) {
						const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
						let buffer = '';
						for (;;) {
							const { value, done } = await reader.read();
							if (done) break;
							buffer += value;
							let end: number;
							while ((end = buffer.indexOf('\n\n')) >= 0) {
								this.dispatch(buffer.slice(0, end));
								buffer = buffer.slice(end + 2);
							}
						}
					}
				} catch {
					// Dropped or aborted: retried below unless closed.
				}
				if (!controller.signal.aborted) await new Promise((r) => setTimeout(r, 5000));
			}
		};
		void run();
	}

	private dispatch(block: string): void {
		let event = 'message';
		let data = '';
		for (const line of block.split('\n')) {
			if (line.startsWith('event: ')) event = line.slice(7);
			else if (line.startsWith('data: ')) data += line.slice(6);
		}
		if (!data) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(data);
		} catch {
			return;
		}
		for (const listener of this.listeners.get(event) ?? []) listener(parsed as never);
	}
}
