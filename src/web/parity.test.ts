import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startMockProvider } from '../../test/mockProvider.js';
import { COMMAND_CATALOG } from '../commands/index.js';
import { SHARED_COMMANDS } from '../commands/shared.js';
import { loadConfig } from '../config/config.js';
import { startAstraWebServer, type AstraWebServerHandle } from './server.js';

/** Everything the terminal can do must also work from Web Studio. */

let web: AstraWebServerHandle;
let mock: Awaited<ReturnType<typeof startMockProvider>>;
const cwd = mkdtempSync(join(tmpdir(), 'astra-parity-'));

const call = async (path: string, body?: unknown) => {
	const res = await fetch(`${web.url}${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { Authorization: `Bearer ${web.token}`, 'Content-Type': 'application/json' },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: res.status, json: (await res.json()) as any };
};
const waitFor = async (check: (state: any) => boolean) => {
	for (let i = 0; i < 100; i++) {
		const { json } = await call('api/state');
		if (check(json)) return json;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error('Timed out');
};

beforeAll(async () => {
	mkdirSync(join(cwd, '.astra'));
	writeFileSync(join(cwd, 'a.txt'), 'SECRET_MARKER');
	mock = await startMockProvider((body, i) => {
		const last = JSON.stringify(body.messages.at(-1));
		if (last.includes('read it')) return { toolCalls: [{ name: 'read', input: { filePath: 'a.txt' } }] };
		if (last.includes('run it')) return { toolCalls: [{ name: 'bash', input: { command: 'npm --version' } }] };
		return { text: `answer ${i}` };
	});
	web = await startAstraWebServer({ cwd, skipMcpConnect: true, skipUpdateCheck: true });
});
afterAll(async () => {
	await web.close();
	await mock.close();
});

test('every terminal command is handled by the web client', async () => {
	const client = readFileSync(new URL('./public/app.js', import.meta.url), 'utf-8');
	const { json } = await call('api/state');
	expect(json.commands).toHaveLength(COMMAND_CATALOG.length);
	for (const { command } of COMMAND_CATALOG) expect(client, command).toContain(`'${command}'`);
	for (const name of SHARED_COMMANDS) {
		expect(client, name).toContain(`'/${name}'`);
		expect((await call('api/command', { name, args: '', silent: true })).json.message, name).toBeTruthy();
	}
	expect((await call('api/command', { name: 'help' })).json.message).toContain('/sandbox');
	expect((await call('api/command', { name: 'nope' })).status).toBe(400);
});

test('custom URL: test, save, choose, chat, follow up', async () => {
	const form = { name: 'Web Acme', baseUrl: `${mock.origin}/v1`, api: 'openai', requiresApiKey: true, apiKey: 'web-key' };
	expect((await call('api/providers/test', form)).json).toMatchObject({ ok: true, models: ['mock-1', 'mock-2'] });
	expect((await call('api/providers', form)).json).toMatchObject({ ok: true, id: 'web-acme' });
	expect((await call('api/models')).json.models.map((m: any) => m.ref)).toContain('web-acme/mock-1');
	expect((await call('api/model', { model: 'web-acme/mock-1' })).status).toBe(200);
	const config = JSON.stringify((await call('api/config')).json);
	expect(config).toContain('web-acme');
	expect(config).not.toContain('web-key');

	await call('api/chat', { prompt: 'read it' });
	await waitFor((s) => !s.isRunning && s.session.usage.turns === 1);
	await call('api/chat', { prompt: 'and now?' });
	await waitFor((s) => !s.isRunning && s.session.usage.turns === 2);
	expect(JSON.stringify(mock.chats().at(-1)!.body.messages)).toContain('SECRET_MARKER');
});

test('the up arrow offers this session first, slash commands included', async () => {
	const before = (await call('api/state')).json;
	const recent = async () => (await call('api/state')).json.promptHistory.slice(-2);
	await call('api/history', { prompt: '/usage' });
	expect(await recent()).toEqual(['and now?', '/usage']);

	await call('api/sessions/new', {});
	await call('api/history', { prompt: '/clear' });
	await call('api/history', { prompt: '/model' });
	expect(await recent()).toEqual(['/usage', '/model']);

	await call('api/sessions/load', { id: before.session.id });
	expect(await recent()).toEqual(['read it', 'and now?']);
});

test('permission prompts say what "for this session" covers', async () => {
	await call('api/chat', { prompt: 'run it' });
	const state = await waitFor((s) => s.pendingPermission);
	expect(state.pendingPermission).toMatchObject({ toolName: 'bash', sessionScope: expect.any(String), reason: expect.any(String) });
	await call(`api/permissions/${state.pendingPermission.id}`, { decision: 'deny' });
	await waitFor((s) => !s.isRunning);
});

test('trust: review, refuse a stale review, accept, revoke', async () => {
	const file = join(cwd, '.astra', 'permissions.json');
	const rules = (pattern: string) => JSON.stringify({ permissions: [{ effect: 'allow', tool: 'bash', pattern }] });
	writeFileSync(file, rules('npm test'));
	const seen = (await call('api/state')).json.trust;
	expect(seen.needsReview).toBe(true);
	writeFileSync(file, rules('*'));
	expect((await call('api/trust', { hash: seen.hash })).status).toBe(409);
	expect((await call('api/trust', { hash: (await call('api/state')).json.trust.hash })).status).toBe(200);
	expect((await call('api/state')).json.trust.trusted).toBe(true);
	await call('api/command', { name: 'trust', args: 'revoke' });
	expect((await call('api/state')).json.trust.trusted).toBe(false);

	// The text command needs the same look-first step.
	const run = async (args: string) => (await call('api/command', { name: 'trust', args })).json.message as string;
	writeFileSync(file, rules('git *'));
	expect(await run('accept')).toContain('git *');
	expect(await run('accept')).toContain('Folder trusted');
});

test('rules, sandbox, language servers and keys', async () => {
	const run = async (name: string, args: string) => (await call('api/command', { name, args, silent: true })).json.message as string;
	await run('permissions', 'allow bash npm test *');
	await run('permissions', 'deny bash(git push *)');
	expect(loadConfig().permissions).toEqual([
		{ effect: 'allow', tool: 'bash', pattern: 'npm test *' },
		{ effect: 'deny', tool: 'bash', pattern: 'git push *' },
	]);
	expect(await run('permissions', '')).toContain('git push *');
	await run('permissions', 'remove 1');
	expect(loadConfig().permissions).toHaveLength(1);
	expect(await run('permissions', 'allow')).toContain('Add rules with');
	await run('lsp', 'on');
	expect((await call('api/state')).json.safety.lsp).toBe(true);
	const warning = await run('keys', 'secure');
	expect(warning).toContain('Astra Live');
	expect(loadConfig().keyStorage ?? 'plain').toBe('plain'); // the warning alone changes nothing
	expect(await run('sandbox', process.platform === 'win32' ? 'on' : '')).toBeTruthy();
});

test('command replies can be removed, answers cannot; /keys lists only saved keys', async () => {
	await call('api/command', { name: 'keys', args: '' });
	const turns = (await call('api/state')).json.session.turns;
	const reply = turns.at(-1);
	expect(reply).toMatchObject({ userPrompt: '/keys', noticeStyle: 'card' });
	expect(reply.agentResponse).toContain('web-acme');
	expect(reply.agentResponse).not.toMatch(/^- (openai|ollama)/m);
	const answer = turns.find((t: any) => !t.isSystemNotice);
	for (const id of [reply.id, answer.id]) await call('api/notices/dismiss', { id });
	const left = (await call('api/state')).json.session.turns.map((t: any) => t.id);
	expect(left).not.toContain(reply.id);
	expect(left).toContain(answer.id);
});
