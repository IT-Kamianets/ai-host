import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Host, HostError, freePort } from '../dist/host.js';

// A tiny agent CLI: answers GET /v1/info with the token from --token-file, and prints its flags and
// one variable of its environment.
const AGENT_BIN = `#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const token = readFileSync(flag('--token-file'), 'utf8').trim();
console.log('flags ' + args.join(' '));
console.log('provider ' + (process.env.FAKE_PROVIDER ?? 'none'));
createServer((req, res) => {
	if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); return res.end(); }
	res.writeHead(200, { 'content-type': 'application/json' });
	res.end(JSON.stringify({ schemaVersion: '0.2', agent: { name: 'fake', version: '1.0.0' }, model: 'm', tools: [] }));
}).listen(Number(flag('--port')), '127.0.0.1');
`;

async function setup() {
	const root = await mkdtemp(join(tmpdir(), 'ai-host-'));
	const port = await freePort(54100);
	const catalog = {
		schemaVersion: 1,
		agents: [{ name: 'fake', title: 'Fake Agent', package: '@test/fake-agent', port, description: 'A test agent.', envPrefix: 'FAKE', env: ['FAKE_KEY'] }],
	};
	const installs: string[] = [];
	const host = new Host({
		root: join(root, 'host'),
		workspaces: join(root, 'AI'),
		corsOrigins: ['capacitor-electron://localhost'],
		fetch: async (input, init) => {
			if (String(input) === 'https://catalog.test/agents.json') return new Response(JSON.stringify(catalog));
			return fetch(input, init);
		},
		catalogUrl: 'https://catalog.test/agents.json',
		installPackage: async (name, prefix) => {
			installs.push(name);
			const dir = join(prefix, 'node_modules', ...name.split('/'));
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: `1.0.${installs.length}`, type: 'module', bin: { 'fake-agent': './cli.js' } }));
			await writeFile(join(dir, 'cli.js'), AGENT_BIN);
		},
	});
	return { root, host, port, installs };
}

test('installs a catalog agent, runs it with the starter flags and stops it', async () => {
	const { root, host, port, installs } = await setup();
	try {
		const added = await host.add({ name: 'fake' });
		assert.deepEqual(installs, ['@test/fake-agent']);
		assert.equal(added.title, 'Fake Agent');
		assert.equal(added.port, port);
		assert.equal(added.url, `http://127.0.0.1:${port}`);
		assert.equal(added.version, '1.0.1');
		assert.equal(added.running, false);
		assert.deepEqual(added.envNeeded, ['FAKE_KEY']);
		assert.ok(added.token.length >= 32);

		await host.setEnv('fake', { FAKE_PROVIDER: 'ollama', FAKE_KEY: 'secret' });
		const env = JSON.parse(await readFile(join(root, 'host', 'agents', 'fake', 'env.json'), 'utf8'));
		assert.equal(env.FAKE_KEY, 'secret');

		const started = await host.start('fake');
		assert.equal(started.running, true);
		assert.deepEqual(started.envSet, ['FAKE_KEY', 'FAKE_PROVIDER']);
		assert.deepEqual(started.settings, { FAKE_PROVIDER: 'ollama' });
		const info = await (await fetch(`${started.url}/v1/info`, { headers: { authorization: `Bearer ${started.token}` } })).json();
		assert.equal(info.agent.name, 'fake');
		const logs = host.logLines('fake').join('\n');
		assert.match(logs, /--serve --port \d+ --home .+ --workspaces .+ --token-file .+ --no-setup --cors capacitor-electron:\/\/localhost/);
		assert.match(logs, /provider ollama/);

		// A second agent from the same catalog port gets another port.
		const other = await host.add({ package: '@test/fake-agent', name: 'fake-two' });
		assert.notEqual(other.port, port);

		const stopped = await host.stop('fake');
		assert.equal(stopped.running, false);
		assert.equal(stopped.error, undefined);
		assert.equal((await host.list()).length, 2);

		await host.remove('fake-two', true);
		assert.deepEqual((await host.list()).map((a) => a.name), ['fake']);
	} finally {
		host.stopAll();
		await rm(root, { recursive: true, force: true });
	}
});

test('update reinstalls and restarts a running agent; state survives a new Host', async () => {
	const { root, host, installs } = await setup();
	try {
		await host.add({ name: 'fake' });
		await host.start('fake');
		const updated = await host.update('fake');
		assert.equal(installs.length, 2);
		assert.equal(updated.version, '1.0.2');
		assert.equal(updated.running, true);
		host.stopAll();

		const again = new Host({ root: join(root, 'host'), workspaces: join(root, 'AI') });
		const [agent] = await again.list();
		assert.equal(agent.name, 'fake');
		assert.equal(agent.version, '1.0.2');
		assert.equal(agent.running, false);
		assert.equal(agent.token, updated.token);
	} finally {
		host.stopAll();
		await rm(root, { recursive: true, force: true });
	}
});

test('refuses bad names, unknown agents and bad variables', async () => {
	const { root, host } = await setup();
	try {
		await assert.rejects(host.add({ name: 'nope' }), (e: unknown) => e instanceof HostError && e.code === 'not_found');
		await assert.rejects(host.add({ package: 'bad name; rm -rf /' }), (e: unknown) => e instanceof HostError && e.code === 'bad_request');
		await assert.rejects(host.start('fake'), (e: unknown) => e instanceof HostError && e.code === 'not_found');
		await host.add({ name: 'fake' });
		await assert.rejects(host.add({ name: 'fake' }), /already installed/);
		await assert.rejects(host.setEnv('fake', { 'bad-name': 'x' }), /not a variable name/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('a crashing agent reports why it did not start', async () => {
	const { root, host } = await setup();
	try {
		await host.add({ name: 'fake' });
		const cli = join(root, 'host', 'agents', 'fake', 'package', 'node_modules', '@test', 'fake-agent', 'cli.js');
		await writeFile(cli, "console.error('missing ANTHROPIC_API_KEY'); process.exit(3);\n");
		await assert.rejects(host.start('fake'), /did not start[\s\S]*missing ANTHROPIC_API_KEY/);
		const agent = await host.get('fake');
		assert.equal(agent.running, false);
		assert.match(agent.error ?? '', /missing ANTHROPIC_API_KEY/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('Ollama state joins the status, models and recommendations', async () => {
	const pulled: string[] = [];
	const host = new Host({
		root: join(tmpdir(), 'ai-host-ollama-unused'),
		ollama: {
			detect: async () => ({ installed: true, running: true, version: '0.12.0', host: 'http://127.0.0.1:11434' }),
			installCommand: () => 'winget install Ollama.Ollama',
			install: async () => undefined,
			start: async () => undefined,
			list: async () => [{ name: 'qwen3:8b', sizeBytes: 5 }],
			pull: async (name, onProgress) => {
				pulled.push(name);
				onProgress({ status: 'pulling', percent: 50, completedBytes: 1, totalBytes: 2 });
			},
			remove: async () => undefined,
			recommend: async () => [
				{ name: 'qwen3:14b', sizeBytes: 9.5, runsOn: 'gpu', reason: 'fits' },
				{ name: 'qwen3:8b', sizeBytes: 5, runsOn: 'gpu', reason: 'fits' },
			],
		},
	});
	const state = await host.ollama();
	assert.equal(state.running, true);
	assert.deepEqual(state.models, [{ id: 'qwen3:8b', sizeBytes: 5 }]);
	assert.deepEqual(state.recommended.map((r) => [r.name, r.downloaded, r.sizeBytes]), [['qwen3:14b', false, 10], ['qwen3:8b', true, 5]]);
	assert.equal(state.installCommand, 'winget install Ollama.Ollama');

	const events: Array<{ status: string; done?: boolean }> = [];
	await host.pullModel('qwen3:14b', (e) => events.push(e));
	assert.deepEqual(pulled, ['qwen3:14b']);
	assert.deepEqual(events.map((e) => [e.status, e.done ?? false]), [['pulling', false], ['success', true]]);
	await assert.rejects(host.pullModel('bad name', () => undefined), /not a model name/);
});

test('a model download can be cancelled', async () => {
	let started: (() => void) | undefined;
	const running = new Promise<void>((resolve) => (started = resolve));
	const host = new Host({
		root: join(tmpdir(), 'ai-host-cancel-unused'),
		ollama: {
			detect: async () => ({ installed: true, running: true, host: 'http://127.0.0.1:11434' }),
			installCommand: () => '',
			install: async () => undefined,
			start: async () => undefined,
			list: async () => [],
			pull: (_name, onProgress, signal) =>
				new Promise<void>((_resolve, reject) => {
					onProgress({ status: 'pulling', percent: 10, completedBytes: 1, totalBytes: 10 });
					started?.();
					signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
				}),
			remove: async () => undefined,
			recommend: async () => [],
		},
	});
	const events: Array<{ status: string; done?: boolean; cancelled?: boolean; error?: string }> = [];
	const pulling = host.pullModel('qwen3:4b', (e) => events.push(e));

	await running;
	assert.equal(host.cancelPull('other:1b'), false);
	assert.equal(host.cancelPull('qwen3:4b'), true);
	await pulling;
	assert.deepEqual(events.map((e) => [e.status, e.done ?? false, e.cancelled ?? false, e.error ?? '']), [
		['pulling', false, false, ''],
		['cancelled', true, true, ''],
	]);
	// Nothing runs now, and the same model can be downloaded again.
	assert.equal(host.cancelPull('qwen3:4b'), false);
});

test('the Electron entry the platform imports is exported', async () => {
	const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
	const entry = `./${pkg.capacitor.electron.src}/dist/plugin.mjs`;
	assert.equal(pkg.exports[entry], entry);
});

test('Windows command arguments are quoted when they have spaces', async () => {
	const { quoteWindowsArg } = await import('../dist/host.js');
	assert.equal(quoteWindowsArg('install'), 'install');
	assert.equal(quoteWindowsArg('C:\Users\John Smith\AppData'), '"C:\Users\John Smith\AppData"');
	assert.equal(quoteWindowsArg('@wawjs/waw-code@latest'), '@wawjs/waw-code@latest');
	assert.throws(() => quoteWindowsArg('a"b'), /cannot be passed/);
});
