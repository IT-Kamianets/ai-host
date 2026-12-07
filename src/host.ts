import { exec, execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { CatalogAgent, HostAgent, HostStatus, OllamaState, PullProgressEvent } from './definitions.js';

export type * from './definitions.js';

/** The framework catalog of installable agents. */
export const CATALOG_URL = 'https://ai.itkamianets.com/agents.json';

const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const LOG_LINES = 300;
/** Variables whose values are settings, not secrets, so the app may show them. */
const PUBLIC_ENV = /(_PROVIDER|_MODEL)$|^OLLAMA_HOST$/;

/** Runs a command and resolves with its output, or null when it is missing or fails. */
export type Runner = (file: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<{ ok: boolean; output: string }>;

/**
 * One argument for cmd.exe: quoted when it has spaces or shell characters. Arguments are names and
 * paths the host checked, so they hold no quotes themselves.
 */
export function quoteWindowsArg(arg: string): string {
	if (arg.includes('"')) throw new HostError('bad_request', `${arg} cannot be passed to a command.`);
	return /[\s&|<>^()%!,;=]/.test(arg) ? `"${arg}"` : arg;
}

const defaultRunner: Runner = (file, args, options = {}) =>
	new Promise((done) => {
		const settings = { cwd: options.cwd, timeout: options.timeoutMs ?? 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
		const finish = (error: Error | null, stdout: string, stderr: string) => done({ ok: !error, output: `${stdout ?? ''}${stderr ?? ''}` });
		if (process.platform === 'win32') {
			// npm is npm.cmd on Windows, which runs only through cmd.exe: one quoted command line.
			let line: string;
			try {
				line = [file, ...args].map(quoteWindowsArg).join(' ');
			} catch (error) {
				done({ ok: false, output: (error as Error).message });
				return;
			}
			exec(line, settings, finish);
		} else {
			execFile(file, args, settings, finish);
		}
	});

export interface HostOptions {
	/** The host's data folder: installed packages, agent homes, tokens and settings. */
	root: string;
	/** Where agents' projects get their folders: <workspaces>/<agent>. Default ~/AI. */
	workspaces?: string;
	/** Origins of the app that calls the agents (the desktop app's own origin, the dev server). */
	corsOrigins?: string[];
	catalogUrl?: string;
	fetch?: typeof fetch;
	run?: Runner;
	spawnProcess?: typeof spawn;
	/** Installs a package into a folder. Default: npm install --prefix. */
	installPackage?: (packageName: string, prefix: string) => Promise<void>;
	/** Called when an agent starts, stops or changes. */
	onChange?: () => void;
	/** Ollama functions; default @wawjs/ai-ollama (loaded when first used). */
	ollama?: OllamaApi;
	/** The address the app uses for an agent; default http://127.0.0.1:<port>. A server host gives /agents/<name>. */
	agentUrl?: (agent: { name: string; port: number }) => string;
}

export interface OllamaApi {
	detect(): Promise<{ installed: boolean; running: boolean; version?: string; host: string }>;
	installCommand(): string;
	install(): Promise<void>;
	start(): Promise<void>;
	list(): Promise<Array<{ name: string; sizeBytes: number }>>;
	pull(name: string, onProgress: (p: { status: string; percent: number; completedBytes: number; totalBytes: number }) => void, signal?: AbortSignal): Promise<void>;
	remove(name: string): Promise<void>;
	recommend(): Promise<Array<{ name: string; sizeBytes: number; runsOn: 'gpu' | 'unified' | 'cpu'; reason: string }>>;
}

interface AgentRecord {
	name: string;
	title: string;
	package: string;
	version: string;
	port: number;
	autostart: boolean;
	envPrefix?: string;
	envNeeded: string[];
}

interface HostState {
	agents: Record<string, AgentRecord>;
}

interface Running {
	child: ChildProcess;
	stopping: boolean;
	startedAt: number;
}

/** An error the app can show as it is. */
export class HostError extends Error {
	override readonly name = 'HostError';
	constructor(
		readonly code: 'bad_request' | 'not_found' | 'node_missing' | 'npm_missing' | 'install_failed' | 'start_failed',
		message: string,
	) {
		super(message);
	}
}

/**
 * Installs agent CLIs from npm and runs them on this computer, each with its own port, token, data
 * folder and environment, the way the CLI Agent starter's flags expect:
 * `<agent> --serve --port N --home H --workspaces W --token-file T --no-setup --cors ORIGINS`.
 */
export class Host {
	readonly root: string;
	readonly workspaces: string;
	private readonly run: Runner;
	private readonly fetchImpl: typeof fetch;
	private readonly running = new Map<string, Running>();
	private readonly logs = new Map<string, string[]>();
	private readonly errors = new Map<string, string>();
	private readonly pulls = new Map<string, AbortController>();
	private nodeCommand?: { file: string; env: Record<string, string>; version: string; builtIn: boolean };
	private stateCache?: HostState;
	private ollamaApi?: OllamaApi;

	constructor(private readonly options: HostOptions) {
		this.root = resolve(options.root);
		this.workspaces = resolve(options.workspaces ?? join(homedir(), 'AI'));
		this.run = options.run ?? defaultRunner;
		this.fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args));
	}

	// Paths

	private agentDir(name: string): string {
		return join(this.root, 'agents', name);
	}
	private packageDir(name: string): string {
		return join(this.agentDir(name), 'package');
	}
	private homeDir(name: string): string {
		return join(this.agentDir(name), 'home');
	}
	private tokenFile(name: string): string {
		return join(this.agentDir(name), 'token');
	}
	private envFile(name: string): string {
		return join(this.agentDir(name), 'env.json');
	}

	// State

	private async state(): Promise<HostState> {
		if (this.stateCache) return this.stateCache;
		try {
			const parsed = JSON.parse(await readFile(join(this.root, 'host.json'), 'utf8')) as Partial<HostState>;
			this.stateCache = { agents: parsed.agents ?? {} };
		} catch {
			this.stateCache = { agents: {} };
		}
		return this.stateCache;
	}

	private async save(): Promise<void> {
		const state = await this.state();
		await writeJson(join(this.root, 'host.json'), state);
	}

	private async record(name: string): Promise<AgentRecord> {
		const record = (await this.state()).agents[name];
		if (!record) throw new HostError('not_found', `No agent ${name} is installed.`);
		return record;
	}

	private async readEnv(name: string): Promise<Record<string, string>> {
		try {
			return JSON.parse(await readFile(this.envFile(name), 'utf8')) as Record<string, string>;
		} catch {
			return {};
		}
	}

	private async token(name: string): Promise<string> {
		try {
			const saved = (await readFile(this.tokenFile(name), 'utf8')).trim();
			if (saved.length >= 32) return saved;
		} catch {
			// Made below.
		}
		const token = randomBytes(32).toString('base64url');
		await mkdir(this.agentDir(name), { recursive: true });
		await writeFile(this.tokenFile(name), `${token}\n`, { mode: 0o600 });
		await chmod(this.tokenFile(name), 0o600).catch(() => undefined);
		return token;
	}

	private async view(record: AgentRecord): Promise<HostAgent> {
		const env = await this.readEnv(record.name);
		const error = this.errors.get(record.name);
		return {
			name: record.name,
			title: record.title,
			package: record.package,
			version: record.version,
			port: record.port,
			url: this.options.agentUrl?.(record) ?? `http://127.0.0.1:${record.port}`,
			token: await this.token(record.name),
			running: this.running.has(record.name),
			autostart: record.autostart,
			...(record.envPrefix ? { envPrefix: record.envPrefix } : {}),
			envSet: Object.keys(env).sort(),
			settings: Object.fromEntries(Object.entries(env).filter(([key]) => PUBLIC_ENV.test(key))),
			envNeeded: record.envNeeded,
			workspaces: join(this.workspaces, record.name),
			...(error ? { error } : {}),
		};
	}

	private changed(): void {
		this.options.onChange?.();
	}

	// Node.js and npm

	/** Node.js on this computer when it is 24 or newer, else Electron's own Node (ELECTRON_RUN_AS_NODE). */
	async node(): Promise<{ file: string; env: Record<string, string>; version: string; builtIn: boolean }> {
		if (this.nodeCommand) return this.nodeCommand;
		const found = await this.run('node', ['--version']);
		const version = found.ok ? found.output.trim().replace(/^v/, '') : '';
		if (found.ok && Number(version.split('.')[0]) >= 24) {
			this.nodeCommand = { file: 'node', env: {}, version, builtIn: false };
		} else if (process.versions.electron) {
			this.nodeCommand = { file: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, version: process.versions.node, builtIn: true };
		} else {
			throw new HostError('node_missing', 'Agents need Node.js 24 or newer. Install it from https://nodejs.org.');
		}
		return this.nodeCommand;
	}

	async status(): Promise<HostStatus> {
		let node: HostStatus['node'] = { found: false, builtIn: false };
		try {
			const n = await this.node();
			node = { found: true, version: n.version, builtIn: n.builtIn };
		} catch {
			// Not found: reported as such.
		}
		const npm = await this.run('npm', ['--version']);
		return {
			node,
			npm: npm.ok ? { found: true, version: npm.output.trim() } : { found: false },
			root: this.root,
			platform: process.platform,
		};
	}

	private async install(packageName: string, prefix: string): Promise<void> {
		if (this.options.installPackage) return this.options.installPackage(packageName, prefix);
		const npm = await this.run('npm', ['--version']);
		if (!npm.ok) throw new HostError('npm_missing', 'Installing agents needs npm, which comes with Node.js. Install Node.js 24 from https://nodejs.org, then try again.');
		await mkdir(prefix, { recursive: true });
		const result = await this.run('npm', ['install', '--prefix', prefix, '--omit=dev', '--no-audit', '--no-fund', `${packageName}@latest`], { timeoutMs: 10 * 60_000 });
		if (!result.ok) throw new HostError('install_failed', `npm could not install ${packageName}:\n${result.output.trim().split('\n').slice(-8).join('\n')}`);
	}

	// Catalog

	async catalog(): Promise<CatalogAgent[]> {
		const response = await this.fetchImpl(this.options.catalogUrl ?? CATALOG_URL);
		if (!response.ok) throw new Error(`The agent catalog answered ${response.status}.`);
		const body = (await response.json()) as { agents?: CatalogAgent[] };
		return (body.agents ?? []).filter((a) => AGENT_NAME.test(a.name) && PACKAGE_NAME.test(a.package));
	}

	// Agents

	async list(): Promise<HostAgent[]> {
		const state = await this.state();
		return Promise.all(Object.values(state.agents).map((r) => this.view(r)));
	}

	async get(name: string): Promise<HostAgent> {
		return this.view(await this.record(name));
	}

	/** Installs a catalog agent by name, or an npm package (named after the package unless a name is given). */
	async add(target: { name?: string; package?: string }): Promise<HostAgent> {
		let entry: CatalogAgent | undefined;
		if (target.package) {
			if (!PACKAGE_NAME.test(target.package)) throw new HostError('bad_request', `${target.package} is not an npm package name.`);
			entry = (await this.catalog().catch(() => [])).find((a) => a.package === target.package);
		} else if (target.name) {
			entry = (await this.catalog()).find((a) => a.name === target.name);
			if (!entry) throw new HostError('not_found', `The catalog has no agent ${target.name}. Install it by npm package instead.`);
		} else {
			throw new HostError('bad_request', 'Give a catalog name or an npm package.');
		}
		const packageName = target.package ?? entry!.package;
		const name = target.name ?? entry?.name ?? packageName.split('/').pop()!;
		if (!AGENT_NAME.test(name)) throw new HostError('bad_request', `${name} cannot be an agent name: use lowercase letters, digits and dashes.`);
		const state = await this.state();
		if (state.agents[name]) throw new HostError('bad_request', `${name} is already installed.`);

		await this.install(packageName, this.packageDir(name));
		const meta = await this.packageMeta(name, packageName);
		const taken = new Set(Object.values(state.agents).map((a) => a.port));
		const record: AgentRecord = {
			name,
			title: entry?.title ?? name,
			package: packageName,
			version: meta.version,
			port: await freePort(entry?.port ?? 53100, taken),
			autostart: true,
			...(entry?.envPrefix ? { envPrefix: entry.envPrefix } : {}),
			envNeeded: entry?.env ?? [],
		};
		state.agents[name] = record;
		await this.save();
		await this.token(name);
		await mkdir(join(this.workspaces, name), { recursive: true });
		this.changed();
		return this.view(record);
	}

	async update(name: string): Promise<HostAgent> {
		const record = await this.record(name);
		const wasRunning = this.running.has(name);
		if (wasRunning) await this.stop(name);
		await this.install(record.package, this.packageDir(name));
		record.version = (await this.packageMeta(name, record.package)).version;
		await this.save();
		if (wasRunning) return this.start(name);
		this.changed();
		return this.view(record);
	}

	async remove(name: string, purge = false): Promise<void> {
		await this.record(name);
		await this.stop(name);
		const state = await this.state();
		delete state.agents[name];
		await this.save();
		await rm(this.packageDir(name), { recursive: true, force: true });
		if (purge) await rm(this.agentDir(name), { recursive: true, force: true });
		this.logs.delete(name);
		this.errors.delete(name);
		this.changed();
	}

	async setAutostart(name: string, autostart: boolean): Promise<HostAgent> {
		const record = await this.record(name);
		record.autostart = autostart;
		await this.save();
		return this.view(record);
	}

	async setEnv(name: string, set: Record<string, string> = {}, unset: string[] = []): Promise<HostAgent> {
		const record = await this.record(name);
		const env = await this.readEnv(name);
		for (const key of [...Object.keys(set), ...unset]) {
			if (!ENV_NAME.test(key)) throw new HostError('bad_request', `${key} is not a variable name.`);
		}
		for (const [key, value] of Object.entries(set)) {
			if (value === '') delete env[key];
			else env[key] = String(value);
		}
		for (const key of unset) delete env[key];
		await writeJson(this.envFile(name), env, 0o600);
		if (this.running.has(name)) {
			await this.stop(name);
			return this.start(name);
		}
		return this.view(record);
	}

	/** The port of an installed agent, or null; the server host proxies /agents/<name>/ to it. */
	async portOf(name: string): Promise<number | null> {
		return (await this.state()).agents[name]?.port ?? null;
	}

	logLines(name: string): string[] {
		return [...(this.logs.get(name) ?? [])];
	}

	private async packageMeta(name: string, packageName: string): Promise<{ version: string; bin: string }> {
		const dir = join(this.packageDir(name), 'node_modules', ...packageName.split('/'));
		let pkg: { version?: string; bin?: string | Record<string, string> };
		try {
			pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
		} catch {
			throw new HostError('install_failed', `${packageName} is not installed in ${this.packageDir(name)}.`);
		}
		const short = packageName.split('/').pop()!;
		const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin ? (pkg.bin[short] ?? Object.values(pkg.bin)[0]) : undefined;
		if (!bin) throw new HostError('install_failed', `${packageName} has no command (no "bin" in its package.json), so it is not an agent CLI.`);
		return { version: pkg.version ?? '0.0.0', bin: join(dir, bin) };
	}

	async start(name: string): Promise<HostAgent> {
		const record = await this.record(name);
		if (this.running.has(name)) return this.view(record);
		const node = await this.node();
		const { bin } = await this.packageMeta(name, record.package);
		const token = await this.token(name);
		const workspaces = join(this.workspaces, name);
		await mkdir(this.homeDir(name), { recursive: true });
		await mkdir(workspaces, { recursive: true });
		const args = [
			bin,
			'--serve',
			'--port',
			String(record.port),
			'--home',
			this.homeDir(name),
			'--workspaces',
			workspaces,
			'--token-file',
			this.tokenFile(name),
			'--no-setup',
			...(this.options.corsOrigins?.length ? ['--cors', this.options.corsOrigins.join(',')] : []),
		];
		const env = { ...process.env, ...(await this.readEnv(name)), ...node.env } as Record<string, string>;
		const child = (this.options.spawnProcess ?? spawn)(node.file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		const entry: Running = { child, stopping: false, startedAt: Date.now() };
		this.running.set(name, entry);
		this.errors.delete(name);
		const lines = this.logs.get(name) ?? [];
		this.logs.set(name, lines);
		const push = (chunk: Buffer) => {
			for (const line of chunk.toString('utf8').split(/\r?\n/)) {
				if (!line.trim()) continue;
				lines.push(line);
				if (lines.length > LOG_LINES) lines.splice(0, lines.length - LOG_LINES);
			}
		};
		child.stdout?.on('data', push);
		child.stderr?.on('data', push);
		const exited = new Promise<number | null>((done) => {
			child.on('error', (error) => {
				lines.push(error.message);
				done(-1);
			});
			child.on('exit', (code) => done(code));
		});
		void exited.then((code) => {
			if (this.running.get(name) !== entry) return;
			this.running.delete(name);
			if (!entry.stopping) this.errors.set(name, `Stopped with code ${code}. ${lines.slice(-3).join(' ')}`.trim());
			this.changed();
		});

		// Ready when GET /v1/info answers with the token.
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			if (!this.running.has(name)) break;
			try {
				const r = await this.fetchImpl(`http://127.0.0.1:${record.port}/v1/info`, { headers: { authorization: `Bearer ${token}` } });
				if (r.ok) {
					this.changed();
					return this.view(record);
				}
			} catch {
				// Not listening yet.
			}
			await sleep(250);
		}
		const why = this.errors.get(name) ?? lines.slice(-5).join('\n');
		await this.stop(name);
		this.errors.set(name, why || 'It did not answer in 30 seconds.');
		throw new HostError('start_failed', `${record.title} did not start. ${why}`.trim());
	}

	async stop(name: string): Promise<HostAgent> {
		const record = await this.record(name);
		const entry = this.running.get(name);
		if (entry) {
			entry.stopping = true;
			const exited = new Promise<void>((done) => entry.child.once('exit', () => done()));
			entry.child.kill();
			await Promise.race([exited, sleep(5000)]);
			if (this.running.get(name) === entry) {
				entry.child.kill('SIGKILL');
				this.running.delete(name);
			}
			this.changed();
		}
		return this.view(record);
	}

	/** Starts every agent marked autostart; failures are kept as the agent's error. */
	async startAutostart(): Promise<void> {
		const state = await this.state();
		for (const record of Object.values(state.agents)) {
			if (record.autostart) await this.start(record.name).catch(() => undefined);
		}
	}

	/** Stops every agent at once, for the app's exit. */
	stopAll(): void {
		for (const entry of this.running.values()) {
			entry.stopping = true;
			entry.child.kill();
		}
		this.running.clear();
	}

	// Ollama

	private async ollamaFns(): Promise<OllamaApi> {
		if (this.options.ollama) return this.options.ollama;
		if (this.ollamaApi) return this.ollamaApi;
		const o = await import('@wawjs/ai-ollama');
		const { detectSystem } = await import('@wawjs/ai-core');
		this.ollamaApi = {
			detect: () => o.detectOllama(),
			installCommand: () => o.installPlan().display,
			install: () => o.installOllama(),
			start: () => o.startOllama(),
			list: () => o.listModels(),
			pull: (name, onProgress, signal) => o.pullModel(name, onProgress, signal ? { signal } : undefined),
			remove: (name) => o.removeModel(name),
			recommend: async () => o.recommendModels(await detectSystem()),
		};
		return this.ollamaApi;
	}

	async ollama(): Promise<OllamaState> {
		const o = await this.ollamaFns();
		const status = await o.detect();
		const models = status.running ? (await o.list().catch(() => [])).map((m) => ({ id: m.name, sizeBytes: m.sizeBytes })) : [];
		const names = new Set(models.map((m) => m.id));
		const recommended = (await o.recommend().catch(() => [])).map((r) => ({
			name: r.name,
			sizeBytes: Math.round(r.sizeBytes),
			runsOn: r.runsOn,
			reason: r.reason,
			downloaded: names.has(r.name),
		}));
		return { ...status, installCommand: o.installCommand(), models, recommended };
	}

	async installOllama(): Promise<OllamaState> {
		const o = await this.ollamaFns();
		await o.install();
		await o.start().catch(() => undefined);
		return this.ollama();
	}

	async startOllama(): Promise<OllamaState> {
		await (await this.ollamaFns()).start();
		return this.ollama();
	}

	/** Downloads a model in the background, reporting progress; resolves when it finished or failed. */
	async pullModel(name: string, onProgress: (event: PullProgressEvent) => void): Promise<void> {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(name)) throw new HostError('bad_request', `${name} is not a model name.`);
		if (this.pulls.has(name)) return;
		const controller = new AbortController();
		this.pulls.set(name, controller);
		try {
			const o = await this.ollamaFns();
			await o.pull(name, (p) => onProgress({ name, ...p }), controller.signal);
			if (controller.signal.aborted) throw new Error('cancelled');
			onProgress({ name, status: 'success', percent: 100, completedBytes: 0, totalBytes: 0, done: true });
		} catch (error) {
			if (controller.signal.aborted) {
				onProgress({ name, status: 'cancelled', percent: 0, completedBytes: 0, totalBytes: 0, done: true, cancelled: true });
			} else {
				onProgress({ name, status: 'error', percent: 0, completedBytes: 0, totalBytes: 0, done: true, error: error instanceof Error ? error.message : String(error) });
			}
		} finally {
			this.pulls.delete(name);
		}
	}

	/** Stops a running download; false when none runs for this model. What was fetched stays on disk. */
	cancelPull(name: string): boolean {
		const controller = this.pulls.get(name);
		if (!controller) return false;
		controller.abort();
		return true;
	}

	async removeModel(name: string): Promise<OllamaState> {
		await (await this.ollamaFns()).remove(name);
		return this.ollama();
	}
}

async function writeJson(file: string, value: unknown, mode?: number): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, JSON.stringify(value, null, '\t'), mode ? { mode } : undefined);
	await rename(temp, file);
	if (mode) await chmod(file, mode).catch(() => undefined);
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

function portFree(port: number): Promise<boolean> {
	return new Promise((done) => {
		const server = createServer();
		server.once('error', () => done(false));
		server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
	});
}

/** The wanted port when nothing uses it, else the next free one. */
export async function freePort(wanted: number, taken: Set<number> = new Set()): Promise<number> {
	for (let port = wanted; port < wanted + 200 && port < 65536; port++) {
		if (!taken.has(port) && (await portFree(port))) return port;
	}
	throw new HostError('start_failed', `No free port near ${wanted}.`);
}
