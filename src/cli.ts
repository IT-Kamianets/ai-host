#!/usr/bin/env node
// The ai-host command on a server: `ai-host serve` runs the host behind nginx (the ai-host service of
// setup.sh), `ai-host key` prints the key the web app signs in with.
import { readFileSync } from 'node:fs';
import { HostServer } from './server.js';

const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

const HELP = `ai-host ${VERSION}: the AI ITKP agent host on a server

Usage:
  ai-host serve [--port 53100] [--root DIR] [--workspaces DIR]
                      run the host API on 127.0.0.1 (nginx passes /host/ and /agents/ to it)
  sudo ai-host key [--new]
                      the key the web app signs in with; --new replaces it
  ai-host --version | --help

Defaults come from AI_HOST_ROOT (/var/lib/ai-host), AI_HOST_WORKSPACES (/srv/ai-host),
AI_HOST_PORT (53100) and AI_HOST_PUBLIC_IP. Install a server with setup.sh:
https://github.com/IT-Kamianets/ai-host#server`;

function flag(args: string[], name: string): string | undefined {
	const at = args.indexOf(name);
	return at >= 0 ? args[at + 1] : undefined;
}

export async function main(args: string[]): Promise<number> {
	const [command] = args;
	if (args.includes('--version') || args.includes('-v')) return void console.log(VERSION), 0;
	if (!command || args.includes('--help') || args.includes('-h') || command === 'help') return void console.log(HELP), 0;
	const env = process.env;
	const server = new HostServer({
		root: flag(args, '--root') ?? env['AI_HOST_ROOT'] ?? '/var/lib/ai-host',
		workspaces: flag(args, '--workspaces') ?? env['AI_HOST_WORKSPACES'] ?? '/srv/ai-host',
		port: Number(flag(args, '--port') ?? env['AI_HOST_PORT'] ?? 53100),
		version: VERSION,
		...(env['AI_HOST_PUBLIC_IP'] ? { publicIp: env['AI_HOST_PUBLIC_IP'] } : {}),
	});
	switch (command) {
		case 'serve': {
			const { url } = await server.listen();
			console.log(`ai-host ${VERSION} listening on ${url}`);
			const stop = () => void server.close().then(() => process.exit(0));
			process.once('SIGTERM', stop);
			process.once('SIGINT', stop);
			return new Promise<number>(() => undefined);
		}
		case 'key':
			console.log(await server.key(args.includes('--new')));
			if (args.includes('--new')) console.error('The web app now asks for this key; the old one no longer works.');
			return 0;
		default:
			console.error(`Unknown command "${command}". Try ai-host --help.`);
			return 2;
	}
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	},
);
