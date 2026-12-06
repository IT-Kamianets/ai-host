import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from '../dist/host.js';
import { HostServer } from '../dist/server.js';
import { detectServerHost, HostServerClient } from '../dist/server-client.js';

// A tiny agent CLI: every path answers with the token from --token-file, echoing the path it got.
const AGENT_BIN = `#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const token = readFileSync(flag('--token-file'), 'utf8').trim();
createServer((req, res) => {
	if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); return res.end(); }
	res.writeHead(200, { 'content-type': 'application/json' });
	res.end(JSON.stringify({ schemaVersion: '0.2', agent: { name: 'fake', version: '1.0.0' }, path: req.url, model: 'm', tools: [] }));
}).listen(Number(flag('--port')), '127.0.0.1');
`;

async function setup(helperOutput = 'NGINX OK\nHTTPS OK', helperOk = true) {
	const root = await mkdtemp(join(tmpdir(), 'ai-host-server-'));
	const agentPort = await freePort(54300);
	const catalog = { schemaVersion: 1, agents: [{ name: 'fake', title: 'Fake Agent', package: '@test/fake-agent', port: agentPort, description: 'A test agent.' }] };
	const helperCalls: string[][] = [];
	let base = '';
	const server = new HostServer({
		root: join(root, 'host'),
		workspaces: join(root, 'work'),
		port: 0,
		version: '9.9.9',
		publicIp: '203.0.113.5',
		catalogUrl: 'https://catalog.test/agents.json',
		resolve: async (name) => (name.endsWith('.test') ? ['203.0.113.5'] : []),
		fetch: async (input, init) => {
			const url = String(input);
			if (url === 'https://catalog.test/agents.json') return new Response(JSON.stringify(catalog));
			// Every *.test domain reaches this server, except wrong.test.
			if (url.endsWith('.test/host/v1/challenge')) {
				return url.includes('wrong.test') ? new Response('nope') : fetch(`${base}/host/v1/challenge`);
			}
			return fetch(input, init);
		},
		installPackage: async (name, prefix) => {
			const dir = join(prefix, 'node_modules', ...name.split('/'));
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', bin: { 'fake-agent': './cli.js' } }));
			await writeFile(join(dir, 'cli.js'), AGENT_BIN);
		},
		helper: async (args) => {
			helperCalls.push(args);
			return { ok: args[0] === 'remove' ? true : helperOk, output: args[0] === 'remove' ? 'REMOVED' : helperOutput };
		},
	});
	const { url } = await server.listen();
	base = url;
	const key = await server.key();
	const call = async (method: string, body: object = {}, auth = key) => {
		const r = await fetch(`${url}/host/v1/call/${method}`, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
		return { status: r.status, body: await r.json() };
	};
	const done = async () => {
		await server.close();
		await rm(root, { recursive: true, force: true });
	};
	return { root, server, url, key, call, helperCalls, done };
}

test('info is open, every method needs the host key, and the key is kept', async () => {
	const s = await setup();
	try {
		const info = await (await fetch(`${s.url}/host/v1/info`)).json();
		assert.deepEqual(info, { host: 'ai-host', version: '9.9.9', keyRequired: true, domain: { name: null, https: false } });
		assert.equal((await s.call('status', {}, 'wrong')).status, 401);
		assert.equal((await s.call('status', {}, '')).status, 401);
		const ok = await s.call('status');
		assert.equal(ok.status, 200);
		assert.equal(ok.body.npm !== undefined, true);
		assert.equal((await s.call('noSuchMethod')).status, 404);
		assert.equal((await s.call('constructor')).status, 404);
		assert.equal((await readFile(join(s.root, 'host', 'key'), 'utf8')).trim(), s.key);
		const renewed = await s.server.key(true);
		assert.notEqual(renewed, s.key);
		assert.equal((await s.call('status')).status, 401, 'the old key stops working at once');
		assert.equal((await s.call('status', {}, renewed)).status, 200);
	} finally {
		await s.done();
	}
});

test('installs and starts an agent; its API answers under /agents/<name>/ with its own token', async () => {
	const s = await setup();
	try {
		const installed = await s.call('install', { name: 'fake' });
		assert.equal(installed.status, 200);
		assert.equal(installed.body.url, '/agents/fake');
		const started = await s.call('start', { name: 'fake' });
		assert.equal(started.body.running, true);
		const token = started.body.token;

		const proxied = await fetch(`${s.url}/agents/fake/v1/info?x=1`, { headers: { authorization: `Bearer ${token}` } });
		assert.equal(proxied.status, 200);
		assert.equal((await proxied.json()).path, '/v1/info?x=1');
		assert.equal((await fetch(`${s.url}/agents/fake/v1/info`)).status, 401, 'the agent checks its token');
		assert.equal((await fetch(`${s.url}/agents/other/v1/info`)).status, 404);

		await s.call('stop', { name: 'fake' });
		assert.equal((await fetch(`${s.url}/agents/fake/v1/info`, { headers: { authorization: `Bearer ${token}` } })).status, 502);
	} finally {
		await s.done();
	}
});

test('sets the domain after checking that it reaches this server, and replaces it', async () => {
	const s = await setup();
	try {
		const bad = await s.call('setDomain', { domain: 'not a domain', email: 'me@example.com' });
		assert.equal(bad.status, 400);
		assert.equal((await s.call('setDomain', { domain: 'site.test', email: 'nope' })).status, 400);
		assert.deepEqual(s.helperCalls, []);
		const elsewhere = await s.call('setDomain', { domain: 'wrong.test', email: 'me@example.com' });
		assert.equal(elsewhere.status, 400);
		assert.match(elsewhere.body.error.message, /not this server/);
		const missing = await s.call('setDomain', { domain: 'nowhere.example', email: 'me@example.com' });
		assert.equal(missing.status, 400);
		assert.deepEqual(s.helperCalls, [], 'nothing reaches nginx before the check passes');

		const set = await s.call('setDomain', { domain: 'https://Site.test/', email: 'me@example.com' });
		assert.equal(set.status, 200);
		assert.equal(set.body.name, 'site.test');
		assert.equal(set.body.https, true);
		assert.deepEqual(set.body.urls, ['https://site.test', 'http://203.0.113.5']);
		assert.deepEqual(s.helperCalls, [['set', 'site.test', 'me@example.com']]);
		assert.deepEqual((await (await fetch(`${s.url}/host/v1/info`)).json()).domain, { name: 'site.test', https: true });

		await s.call('setDomain', { domain: 'other.test', email: 'me@example.com' });
		assert.deepEqual(s.helperCalls.slice(1), [['set', 'other.test', 'me@example.com'], ['remove', 'site.test']]);

		const removed = await s.call('removeDomain');
		assert.equal(removed.body.name, null);
		assert.deepEqual(s.helperCalls.at(-1), ['remove', 'other.test']);
	} finally {
		await s.done();
	}
});

test('the email is optional', async () => {
	const s = await setup();
	try {
		const set = await s.call('setDomain', { domain: 'site.test' });
		assert.equal(set.status, 200);
		assert.equal(set.body.email, undefined);
		assert.deepEqual(s.helperCalls, [['set', 'site.test']]);
	} finally {
		await s.done();
	}
});

test('a failed certificate keeps the domain on HTTP and says why', async () => {
	const s = await setup('NGINX OK\nToo many certificates already issued', false);
	try {
		const set = await s.call('setDomain', { domain: 'site.test', email: 'me@example.com' });
		assert.equal(set.status, 200);
		assert.equal(set.body.https, false);
		assert.deepEqual(set.body.urls, ['http://site.test', 'http://203.0.113.5']);
		assert.match(set.body.error, /Too many certificates/);
	} finally {
		await s.done();
	}
});

test('the browser client detects the server, checks the key and gets events', async () => {
	const s = await setup();
	try {
		const info = await detectServerHost(s.url);
		assert.equal(info?.host, 'ai-host');
		assert.equal(await detectServerHost('http://127.0.0.1:9'), null);

		assert.equal(await new HostServerClient(() => 'wrong', s.url).checkKey(), false);
		const client = new HostServerClient(() => s.key, s.url);
		assert.equal(await client.checkKey(), true);
		const changed = new Promise<void>((done) => void client.addListener('agentsChanged', () => done()));
		await new Promise((r) => setTimeout(r, 200));
		await client.install({ name: 'fake' });
		await Promise.race([changed, new Promise((_, fail) => setTimeout(() => fail(new Error('no agentsChanged event')), 5000))]);
		assert.equal((await client.agents()).agents[0].name, 'fake');
		await assert.rejects(client.uninstall({ name: 'missing' }), /No agent missing/);
		client.close();
	} finally {
		await s.done();
	}
});
