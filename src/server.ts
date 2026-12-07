// The host on a server: the same API as the desktop plugin, over HTTP behind nginx, plus the agents'
// own APIs under /agents/<name>/ and the site's domain. `ai-host serve` runs it (setup.sh installs it as
// the ai-host service). It listens on 127.0.0.1; nginx serves the web app and passes /host/ and /agents/
// here.
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { chmod, chown, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { DomainState, PullProgressEvent, ServerInfo } from './definitions.js';
import { Host, HostError, type HostOptions } from './host.js';

export type * from './definitions.js';

/** The root helper setup.sh installs; the ai user may run it with sudo, nothing else. */
export const DOMAIN_HELPER = '/usr/local/sbin/ai-host-domain';

const DOMAIN_NAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@"'\\]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i;
const MAX_BODY = 1024 * 1024;

/** Runs the domain helper; tests give their own. Resolves with its exit status and output. */
export type HelperRunner = (args: string[]) => Promise<{ ok: boolean; output: string }>;

const sudoHelper: HelperRunner = (args) =>
	new Promise((done) => {
		execFile('sudo', ['-n', DOMAIN_HELPER, ...args], { timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) =>
			done({ ok: !error, output: `${stdout ?? ''}${stderr ?? ''}`.trim() }),
		);
	});

export interface HostServerOptions extends Omit<HostOptions, 'agentUrl' | 'onChange'> {
	/** Default 53100. */
	port?: number;
	/** Default 127.0.0.1: nginx in front. */
	listenHost?: string;
	version?: string;
	/** The domain helper; default `sudo -n /usr/local/sbin/ai-host-domain`. */
	helper?: HelperRunner;
	/** The public IPv4 of this server for the site addresses, when known. */
	publicIp?: string;
	/** Resolves a domain to its addresses; default the system resolver. */
	resolve?: (name: string) => Promise<string[]>;
}

type Method = (options: Record<string, unknown>) => Promise<unknown>;

export class HostServer {
	readonly host: Host;
	private server?: Server;
	private challenge = randomBytes(18).toString('base64url');
	private readonly listeners = new Set<ServerResponse>();
	private readonly methods: Record<string, Method>;

	constructor(private readonly options: HostServerOptions) {
		this.host = new Host({
			...options,
			agentUrl: (agent) => `/agents/${agent.name}`,
			onChange: () => this.broadcast('agentsChanged', {}),
		});
		const h = this.host;
		const name = (o: Record<string, unknown>) => String(o['name'] ?? '');
		this.methods = {
			status: () => h.status(),
			catalog: async () => ({ agents: await h.catalog() }),
			agents: async () => ({ agents: await h.list() }),
			install: (o) => h.add({ ...(o['name'] ? { name: name(o) } : {}), ...(o['package'] ? { package: String(o['package']) } : {}) }),
			update: (o) => h.update(name(o)),
			uninstall: async (o) => void (await h.remove(name(o), o['purge'] === true)),
			start: (o) => h.start(name(o)),
			stop: (o) => h.stop(name(o)),
			setAutostart: (o) => h.setAutostart(name(o), o['autostart'] === true),
			setEnv: (o) => h.setEnv(name(o), (o['set'] as Record<string, string>) ?? {}, (o['unset'] as string[]) ?? []),
			logs: async (o) => ({ lines: h.logLines(name(o)) }),
			ollama: () => h.ollama(),
			installOllama: () => h.installOllama(),
			startOllama: () => h.startOllama(),
			pullModel: async (o) => void h.pullModel(name(o), (event: PullProgressEvent) => this.broadcast('pullProgress', event)),
			cancelPull: async (o) => void h.cancelPull(name(o)),
			removeModel: (o) => h.removeModel(name(o)),
			domain: () => this.domain(),
			setDomain: (o) => this.setDomain(String(o['domain'] ?? ''), o['email'] ? String(o['email']) : ''),
			removeDomain: () => this.removeDomain(),
		};
	}

	// The host key

	private get keyFile(): string {
		return join(this.host.root, 'key');
	}

	/** The key the web app signs in with; made on first use. Read on every request, so `key --new` works at once. */
	async key(renew = false): Promise<string> {
		if (!renew) {
			try {
				const saved = (await readFile(this.keyFile, 'utf8')).trim();
				if (saved.length >= 32) return saved;
			} catch {
				// Made below.
			}
		}
		const key = randomBytes(32).toString('base64url');
		await writeSecret(this.keyFile, `${key}\n`);
		// `sudo ai-host key --new` runs as root: the file goes to the owner of the data folder (the ai user).
		if (process.getuid?.() === 0) {
			const owner = await stat(this.host.root);
			await chown(this.keyFile, owner.uid, owner.gid);
		}
		return key;
	}

	private async authorized(req: IncomingMessage): Promise<boolean> {
		const header = req.headers.authorization ?? '';
		const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7).trim() : '');
		const key = Buffer.from(await this.key());
		return given.length === key.length && timingSafeEqual(given, key);
	}

	// The domain

	private get domainFile(): string {
		return join(this.host.root, 'domain.json');
	}

	async domain(): Promise<DomainState> {
		let saved: Partial<DomainState> = {};
		try {
			saved = JSON.parse(await readFile(this.domainFile, 'utf8')) as Partial<DomainState>;
		} catch {
			// No domain yet.
		}
		const name = saved.name ?? null;
		const https = name ? saved.https === true : false;
		const urls = [...(name ? [`${https ? 'https' : 'http'}://${name}`] : []), ...(this.options.publicIp ? [`http://${this.options.publicIp}`] : [])];
		return {
			name,
			...(saved.email ? { email: saved.email } : {}),
			https,
			urls,
			...(saved.error ? { error: saved.error } : {}),
			...(saved.updatedAt ? { updatedAt: saved.updatedAt } : {}),
		};
	}

	private async saveDomain(state: Omit<DomainState, 'urls'>): Promise<DomainState> {
		await mkdir(dirname(this.domainFile), { recursive: true });
		await writeFile(this.domainFile, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, '\t'));
		return this.domain();
	}

	/**
	 * Points the site at a domain: checks that the domain reaches this server (DNS and nginx), then the
	 * root helper adds it to nginx and gets a Let's Encrypt certificate with HTTP redirected to HTTPS.
	 */
	async setDomain(domain: string, email = ''): Promise<DomainState> {
		const name = domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
		const mail = email.trim();
		if (!DOMAIN_NAME.test(name)) throw new HostError('bad_request', `${domain} is not a domain name. Enter it like agents.example.com.`);
		if (mail && !EMAIL.test(mail)) throw new HostError('bad_request', "That email does not look right. Let's Encrypt sends certificate notices to it; leave it empty to get none.");
		await this.checkPointsHere(name);
		const previous = await this.domain();
		const result = await (this.options.helper ?? sudoHelper)(['set', name, ...(mail ? [mail] : [])]);
		const https = result.ok && /HTTPS OK/.test(result.output);
		const nginxOk = /NGINX OK/.test(result.output);
		if (!nginxOk) {
			throw new HostError('bad_request', `The server could not add ${name} to nginx:\n${tail(result.output)}`);
		}
		if (previous.name && previous.name !== name) await (this.options.helper ?? sudoHelper)(['remove', previous.name]);
		return this.saveDomain({
			name,
			...(mail ? { email: mail } : {}),
			https,
			...(https ? {} : { error: `The site works at http://${name}, but no certificate was issued:\n${tail(result.output)}` }),
		});
	}

	async removeDomain(): Promise<DomainState> {
		const current = await this.domain();
		if (current.name) {
			const result = await (this.options.helper ?? sudoHelper)(['remove', current.name]);
			if (!result.ok) throw new HostError('bad_request', `The server could not remove ${current.name}:\n${tail(result.output)}`);
		}
		return this.saveDomain({ name: null, https: false });
	}

	/** Asks http://<domain>/host/v1/challenge for this server's random word: it answers only if DNS and nginx lead here. */
	private async checkPointsHere(name: string): Promise<void> {
		const fetchImpl = this.options.fetch ?? globalThis.fetch;
		let addresses = '';
		try {
			addresses = (await (this.options.resolve ?? (async (n: string) => (await lookup(n, { all: true })).map((a) => a.address)))(name)).join(', ');
		} catch {
			throw new HostError('bad_request', `${name} does not resolve yet. Add an A record for it with the IP of this server${this.options.publicIp ? ` (${this.options.publicIp})` : ''}, wait a few minutes, then try again.`);
		}
		let answer = '';
		try {
			const response = await fetchImpl(`http://${name}/host/v1/challenge`, { signal: AbortSignal.timeout(10_000) });
			answer = response.ok ? (await response.text()).trim() : '';
		} catch {
			// Not reachable: explained below.
		}
		if (answer !== this.challenge) {
			throw new HostError(
				'bad_request',
				`${name} points at ${addresses}, which is not this server${this.options.publicIp ? ` (${this.options.publicIp})` : ''}, or port 80 is closed. Fix the A record (and remove AAAA records that point elsewhere), wait a few minutes, then try again.`,
			);
		}
	}

	// Events

	private broadcast(event: string, data: unknown): void {
		const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const res of this.listeners) res.write(message);
	}

	// HTTP

	async info(): Promise<ServerInfo> {
		const domain = await this.domain();
		return { host: 'ai-host', version: this.options.version ?? '0.0.0', keyRequired: true, domain: { name: domain.name, https: domain.https } };
	}

	async listen(): Promise<{ url: string; port: number }> {
		await this.key();
		const server = createServer((req, res) => void this.handle(req, res));
		this.server = server;
		const host = this.options.listenHost ?? '127.0.0.1';
		await new Promise<void>((done, fail) => {
			server.once('error', fail);
			server.listen(this.options.port ?? 53100, host, () => done());
		});
		const address = server.address();
		const port = typeof address === 'object' && address ? address.port : (this.options.port ?? 53100);
		void this.host.startAutostart();
		return { url: `http://${host}:${port}`, port };
	}

	async close(): Promise<void> {
		for (const res of this.listeners) res.end();
		this.listeners.clear();
		this.host.stopAll();
		await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
		this.server?.closeAllConnections();
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? '/', 'http://host');
		const path = url.pathname;
		try {
			const agent = /^\/agents\/([a-z0-9][a-z0-9-]{0,39})(\/.*)?$/.exec(path);
			if (agent) return await this.proxy(req, res, agent[1], (agent[2] ?? '/') + url.search);
			if (req.method === 'GET' && path === '/host/v1/info') return send(res, 200, await this.info());
			if (req.method === 'GET' && path === '/host/v1/challenge') {
				res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
				return void res.end(this.challenge);
			}
			if (!path.startsWith('/host/v1/')) return send(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
			if (!(await this.authorized(req))) return send(res, 401, { error: { code: 'unauthorized', message: 'The host key is wrong. Get it on the server with: sudo ai-host key' } });
			if (req.method === 'GET' && path === '/host/v1/events') {
				res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
				res.write(': connected\n\n');
				this.listeners.add(res);
				const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
				req.on('close', () => {
					clearInterval(ping);
					this.listeners.delete(res);
				});
				return;
			}
			const call = /^\/host\/v1\/call\/([A-Za-z]+)$/.exec(path);
			const method = call && Object.hasOwn(this.methods, call[1]) ? this.methods[call[1]] : undefined;
			if (req.method !== 'POST' || !method) return send(res, 404, { error: { code: 'not_found', message: 'No such host method.' } });
			const body = await readBody(req);
			const result = await method(body);
			return send(res, 200, result ?? {});
		} catch (error) {
			if (error instanceof HostError) {
				return send(res, error.code === 'not_found' ? 404 : error.code === 'bad_request' ? 400 : 500, { error: { code: error.code, message: error.message } });
			}
			return send(res, 500, { error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } });
		}
	}

	/** Passes a request to the agent's own API on 127.0.0.1; the agent checks its token itself. */
	private async proxy(req: IncomingMessage, res: ServerResponse, name: string, path: string): Promise<void> {
		const port = await this.host.portOf(name);
		if (!port) return send(res, 404, { error: { code: 'not_found', message: `No agent ${name} is installed.` } });
		const headers = { ...req.headers, host: `127.0.0.1:${port}` };
		const upstream = httpRequest({ host: '127.0.0.1', port, method: req.method, path, headers }, (answer) => {
			res.writeHead(answer.statusCode ?? 502, { ...answer.headers, 'x-accel-buffering': 'no' });
			answer.pipe(res);
		});
		upstream.on('error', () => {
			if (!res.headersSent) send(res, 502, { error: { code: 'unavailable', message: `${name} is not running. Start it on the server page.` } });
			else res.end();
		});
		res.on('close', () => upstream.destroy());
		req.pipe(upstream);
	}
}

function send(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
	res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((done, fail) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				fail(new HostError('bad_request', 'The request is too large.'));
				req.destroy();
			} else chunks.push(chunk);
		});
		req.on('end', () => {
			const text = Buffer.concat(chunks).toString('utf8').trim();
			if (!text) return done({});
			try {
				const parsed = JSON.parse(text) as unknown;
				done(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {});
			} catch {
				fail(new HostError('bad_request', 'The body is not JSON.'));
			}
		});
		req.on('error', fail);
	});
}

function tail(text: string): string {
	return text.trim().split('\n').slice(-12).join('\n');
}

async function writeSecret(file: string, content: string): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, content, { mode: 0o600 });
	await chmod(temp, 0o600).catch(() => undefined);
	await rename(temp, file);
}
