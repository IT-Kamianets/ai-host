/** An agent the framework catalog offers (https://ai.itkamianets.com/agents.json). */
export interface CatalogAgent {
	name: string;
	title: string;
	/** The npm package with the agent's command. */
	package: string;
	/** The port the agent listens on by default. */
	port: number;
	description: string;
	/** Prefix of the agent's environment variables, such as WAW_CODE (WAW_CODE_PROVIDER, WAW_CODE_MODEL). */
	envPrefix?: string;
	/** Variables the agent needs, such as ANTHROPIC_API_KEY. */
	env?: string[];
}

/** An agent installed on this computer by the host. */
export interface HostAgent {
	name: string;
	title: string;
	package: string;
	version: string;
	port: number;
	/** Its API address on this computer, for AgentClient. */
	url: string;
	/** Its API token. It stays on this computer: only the app on this computer receives it. */
	token: string;
	running: boolean;
	/** Started with the app. */
	autostart: boolean;
	envPrefix?: string;
	/** Names of the variables set for it (never the values). */
	envSet: string[];
	/** Values of the settings that are not secrets: *_PROVIDER, *_MODEL and OLLAMA_HOST. */
	settings: Record<string, string>;
	/** Variables the catalog says it needs. */
	envNeeded: string[];
	/** Where its projects get their folders. */
	workspaces: string;
	/** Why it stopped, when it stopped on its own. */
	error?: string;
}

export interface HostStatus {
	/** Node.js runs the agents: the one on this computer, else the app's own (Electron as Node). */
	node: { found: boolean; version?: string; builtIn: boolean };
	/** npm installs the agents; it comes with Node.js. */
	npm: { found: boolean; version?: string };
	/** The host's data folder. */
	root: string;
	platform: string;
}

export interface OllamaModel {
	id: string;
	sizeBytes: number;
}

export interface RecommendedModel {
	name: string;
	sizeBytes: number;
	runsOn: 'gpu' | 'unified' | 'cpu';
	reason: string;
	downloaded: boolean;
}

export interface OllamaState {
	installed: boolean;
	running: boolean;
	version?: string;
	host: string;
	/** The command that installs it on this OS, to show before installing. */
	installCommand: string;
	models: OllamaModel[];
	/** Models that fit this computer, best first. */
	recommended: RecommendedModel[];
}

export interface PullProgressEvent {
	name: string;
	status: string;
	percent: number;
	completedBytes: number;
	totalBytes: number;
	done?: boolean;
	error?: string;
	/** The download was stopped by `cancelPull`; `done` is true and there is no `error`. */
	cancelled?: boolean;
}

/** The domain of a server host (ai-host serve), set from the web app. */
export interface DomainState {
	/** The domain, such as agents.example.com; null while the server answers on its IP only. */
	name: string | null;
	/** Let's Encrypt notices go here. */
	email?: string;
	/** True when the certificate was issued and HTTP redirects to HTTPS. */
	https: boolean;
	/** The site addresses that work now. */
	urls: string[];
	/** Why the last change did not finish (the DNS check or certbot), when it did not. */
	error?: string;
	updatedAt?: string;
}

/** GET /host/v1/info of a server host: open to everyone, so the web app can tell it runs on one. */
export interface ServerInfo {
	host: 'ai-host';
	version: string;
	/** The web app signs in to the server with the host key (`sudo ai-host key`). */
	keyRequired: true;
	domain: { name: string | null; https: boolean };
}

/**
 * The host's API, as the web app sees it. Every method runs in the desktop app's main process; in a
 * browser the plugin is not available (check hostAvailable()).
 */
export interface AiHostPlugin {
	status(): Promise<HostStatus>;
	catalog(): Promise<{ agents: CatalogAgent[] }>;
	agents(): Promise<{ agents: HostAgent[] }>;
	/** Installs a catalog agent by name, or any agent by npm package (with a name for it). */
	install(options: { name?: string; package?: string }): Promise<HostAgent>;
	/** Installs the newest version and restarts the agent when it ran. */
	update(options: { name: string }): Promise<HostAgent>;
	/** Removes the agent; its sessions and projects stay unless purge is true. */
	uninstall(options: { name: string; purge?: boolean }): Promise<void>;
	start(options: { name: string }): Promise<HostAgent>;
	stop(options: { name: string }): Promise<HostAgent>;
	setAutostart(options: { name: string; autostart: boolean }): Promise<HostAgent>;
	/** Sets or removes environment variables (provider, model, API keys) and restarts a running agent. */
	setEnv(options: { name: string; set?: Record<string, string>; unset?: string[] }): Promise<HostAgent>;
	/** The agent's latest output lines. */
	logs(options: { name: string }): Promise<{ lines: string[] }>;
	ollama(): Promise<OllamaState>;
	/** Installs Ollama with the OS package manager. Ask the user first. */
	installOllama(): Promise<OllamaState>;
	startOllama(): Promise<OllamaState>;
	/** Starts a model download; progress arrives as pullProgress events. Ask the user first: models are large. */
	pullModel(options: { name: string }): Promise<void>;
	/**
	 * Stops a model download. The end arrives as a pullProgress event with `cancelled: true`. What was
	 * already downloaded stays, so a later download of the same model continues from there.
	 */
	cancelPull(options: { name: string }): Promise<void>;
	removeModel(options: { name: string }): Promise<OllamaState>;
	addListener(event: 'pullProgress', listener: (event: PullProgressEvent) => void): Promise<{ remove: () => Promise<void> }>;
	addListener(event: 'agentsChanged', listener: () => void): Promise<{ remove: () => Promise<void> }>;
}
