import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockProvider } from '../../test/mockProvider.js';
import { normalizeBaseUrl } from './baseUrl.js';
import { loadConfig, saveConfig } from './config.js';
import { createCredentialStore, getCredentialStore, moveCredentials } from './credentials/index.js';
import { parseModelList, removeCustomProvider, saveCustomProvider, testCustomProvider } from './customProviders.js';
import { filterModelChoices, listModelChoices, resolveModelRef, saveProviderSelection, switchModel } from './models.js';
import { purgeAstraDataDir } from '../updater/index.js';

type Mock = Awaited<ReturnType<typeof startMockProvider>>;
let mock: Mock;
beforeEach(async () => {
	mock = await startMockProvider(() => ({ text: 'ok' }), ['srv-a', 'srv-b']);
});
afterEach(async () => {
	await mock.close();
	saveConfig({ version: '1', activeProvider: null, providers: {} });
});

const custom = (extra = {}) => ({
	name: 'Acme AI', baseUrl: `${mock.origin}/v1`, api: 'openai' as const, requiresApiKey: true, apiKey: 'k-1', ...extra,
});

describe('normalizeBaseUrl', () => {
	test.each([
		['https://api.x.com/v1/', 'openai-compatible', 'https://api.x.com/v1'],
		['https://api.x.com/v1/chat/completions', 'openai-compatible', 'https://api.x.com/v1'],
		['https://api.x.com/anthropic', 'anthropic', 'https://api.x.com/anthropic/v1'],
		['https://api.x.com/anthropic/v1/messages', 'anthropic', 'https://api.x.com/anthropic/v1'],
		['http://localhost:1234/v1', 'openai-compatible', 'http://localhost:1234/v1'],
		['http://192.168.1.5:8000/v1', 'openai-compatible', 'http://192.168.1.5:8000/v1'],
	] as const)('%s (%s) -> %s', (raw, adapter, expected) => {
		expect(normalizeBaseUrl(raw, adapter)).toMatchObject({ ok: true, url: expected });
	});
	test.each(['http://api.x.com/v1', 'https://user:pw@x.com', 'https://x.com/v1?key=1', 'ftp://x.com', 'nonsense', ''])(
		'rejects %s',
		(raw) => expect(normalizeBaseUrl(raw, 'openai-compatible').ok).toBe(false),
	);
});

describe('custom providers', () => {
	test('test, save, pick a discovered model, edit and remove', async () => {
		expect(await testCustomProvider(custom())).toMatchObject({ ok: true, models: ['srv-a', 'srv-b'] });
		expect(await saveCustomProvider(custom())).toMatchObject({ ok: true, id: 'acme-ai' });
		expect(await saveCustomProvider(custom())).toMatchObject({ ok: false }); // name taken
		const refs = (await listModelChoices()).map((c) => c.ref);
		expect(refs).toEqual(expect.arrayContaining(['acme-ai/srv-a', 'acme-ai/srv-b']));

		expect((await switchModel('acme-ai/srv-b')).ok).toBe(true);
		expect(loadConfig().activeProvider).toBe('acme-ai');
		expect(await saveCustomProvider(custom({ id: 'acme-ai', name: 'Acme 2', apiKey: '' }))).toMatchObject({ ok: true });
		expect(await getCredentialStore('acme-ai').get('acme-ai')).toBe('k-1');

		expect(await removeCustomProvider('acme-ai')).toBe(true);
		expect(loadConfig().activeProvider).toBeNull();
		expect(await createCredentialStore('plain').get('acme-ai')).toBeNull();
	});

	test('a saved key is never sent to a different host', async () => {
		await saveCustomProvider(custom());
		const other = await startMockProvider(() => ({ text: 'x' }));
		const moved = custom({ id: 'acme-ai', baseUrl: `${other.origin}/v1`, apiKey: '' });
		await testCustomProvider(moved);
		expect(other.requests[0]?.headers.authorization).toBeUndefined();
		expect(await saveCustomProvider(moved)).toMatchObject({ ok: false, error: expect.stringContaining('host changed') });
		await other.close();
	});

	test('cannot replace a built-in provider', async () => {
		expect(await saveCustomProvider(custom({ name: 'OpenAI' }))).toMatchObject({ ok: false });
	});

	test('model lists keep Ollama-style tags', () => {
		expect(parseModelList('a, b:128000, qwen3:8b, a')).toEqual([{ id: 'a' }, { id: 'b', context: 128000 }, { id: 'qwen3:8b' }]);
	});
});

describe('choosing models', () => {
	test('works across providers, puts recents first and understands OpenRouter IDs', async () => {
		await saveProviderSelection({ providerId: 'deepseek', modelId: 'deepseek-v4-pro', apiKey: 'k' });
		await saveProviderSelection({ providerId: 'openrouter', modelId: 'anthropic/claude-sonnet-5-5', apiKey: 'k' });
		const list = await listModelChoices();
		expect(list[0]).toMatchObject({ ref: 'openrouter/anthropic/claude-sonnet-5-5', active: true, recent: true });
		expect(list[1]!.ref).toBe('deepseek/deepseek-v4-pro');
		expect(list.some((c) => c.providerId === 'openai')).toBe(false); // not connected
		expect(filterModelChoices(list, 'deepseek pro')[0]!.providerId).toBe('deepseek');

		expect(await resolveModelRef('deepseek/deepseek-v4-flash')).toMatchObject({ ok: true });
		expect(await resolveModelRef('deepseek-v4-flash')).toMatchObject({ ok: true, providerId: 'deepseek' });
	});

	test('explains how to connect a provider that has no key', async () => {
		await saveProviderSelection({ providerId: 'deepseek', modelId: 'deepseek-v4-pro', apiKey: 'k' });
		expect(await resolveModelRef('minimax/MiniMax-M3')).toMatchObject({ ok: false, error: expect.stringContaining('/config') });
		expect(await saveProviderSelection({ providerId: 'zai', modelId: 'glm-5.4' })).toMatchObject({ ok: false });
	});
});

test.runIf(process.platform === 'win32')('/keys: keys survive the trip to Windows encryption and back', async () => {
	await saveProviderSelection({ providerId: 'deepseek', modelId: 'deepseek-v4-pro', apiKey: 'sk-päss"1\\x' });
	await saveCustomProvider(custom());
	expect((await moveCredentials('keychain')).moved).toEqual(expect.arrayContaining(['acme-ai', 'deepseek']));
	expect(await createCredentialStore('plain').get('deepseek')).toBeNull();
	expect(await getCredentialStore('deepseek').get('deepseek')).toBe('sk-päss"1\\x');
	expect(await getCredentialStore('acme-ai').get('acme-ai')).toBe('k-1');
	expect((await moveCredentials('plain')).moved).toEqual(expect.arrayContaining(['acme-ai', 'deepseek']));
	expect(await createCredentialStore('plain').get('deepseek')).toBe('sk-päss"1\\x');
	expect(await createCredentialStore('keychain').get('deepseek')).toBeNull();
}, 60_000);

test('uninstall --purge leaves Astra Live alone', () => {
	const dir = join(mkdtempSync(join(tmpdir(), 'astra-purge-')), '.astra');
	mkdirSync(join(dir, 'live-sessions'), { recursive: true });
	mkdirSync(join(dir, 'sessions'));
	writeFileSync(join(dir, 'live-config.json'), '{}');
	writeFileSync(join(dir, 'config.json'), '{}');
	purgeAstraDataDir(dir);
	expect(readdirSync(dir).sort()).toEqual(['live-config.json', 'live-sessions']);
	expect(homedir()).toContain('astra-home-'); // the real home is out of reach here
});
