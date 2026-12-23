import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { startMockProvider, type Responder } from '../../test/mockProvider.js';
import { activateModel, loadConfig, saveConfig } from '../config/config.js';
import { saveCustomProvider } from '../config/customProviders.js';
import { saveProviderSelection } from '../config/models.js';
import { AstraAgent, type RunOptions } from './AstraAgent.js';
import { AgentRunError } from './errors.js';
import { buildActiveModel, getRunSettings } from './model.js';
import { createTurn, recoverPartialOutput } from './turns.js';
import type { ConversationTurn } from './types.js';

/** Real AI SDK adapters over real HTTP; only the provider at the other end is a stand-in. */

type Mock = Awaited<ReturnType<typeof startMockProvider>>;
let mock: Mock;
let cwd: string;

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), 'astra-e2e-'));
	writeFileSync(join(cwd, 'a.txt'), 'SECRET_MARKER');
});
afterEach(async () => {
	await mock?.close();
	saveConfig({ version: '1', activeProvider: null, providers: {} });
	rmSync(cwd, { recursive: true, force: true });
});

const readsFileFirst: Responder = (_body, i) =>
	i === 0
		? { reasoning: 'THINKING_X', text: 'Let me look.', toolCalls: [{ name: 'read', input: { filePath: 'a.txt' } }] }
		: { reasoning: `THINKING_${i}`, text: `answer ${i}` };

async function runTurn(prompt: string, history: ConversationTurn[] = [], extra: Partial<RunOptions> = {}, summary?: string) {
	const active = await buildActiveModel();
	const output = await new AstraAgent().run(
		{ prompt, conversationHistory: history, compactedSummary: summary },
		{ ...getRunSettings(active, 'medium'), cwd, onToken: () => {}, ...extra },
	);
	return { output, turn: createTurn(output, active, { userPrompt: prompt }) };
}

async function useBuiltIn(providerId: string, modelId: string, path: string) {
	const saved = await saveProviderSelection({ providerId, modelId, apiKey: 'test-key', baseUrl: `${mock.origin}${path}` });
	expect(saved).toMatchObject({ ok: true });
}

describe('DeepSeek', () => {
	/** Same rule as the real API: with tools, every earlier assistant message needs reasoning_content. */
	const strict = (respond: Responder): Responder => (body, i) =>
		body.messages.some((m: any) => m.role === 'assistant' && typeof m.reasoning_content !== 'string')
			? { error: { status: 400, message: 'The reasoning_content in the thinking mode must be passed back to the API.' } }
			: respond(body, i);

	test('follow-up questions work and still see earlier tool results and reasoning', async () => {
		mock = await startMockProvider(strict(readsFileFirst));
		await useBuiltIn('deepseek', 'deepseek-v4-pro', '/v1');
		const first = await runTurn('read a.txt');
		expect(first.output.response).toBe('answer 1');
		const second = await runTurn('what did it say?', [first.turn]);
		expect(second.output.response).toBe('answer 2');

		const request = mock.chats().at(-1)!;
		expect(request.path).toBe('/v1/chat/completions');
		expect(request.headers.authorization).toBe('Bearer test-key');
		const sent = JSON.stringify(request.body.messages);
		expect(sent).toContain('SECRET_MARKER');
		expect(sent).toContain('THINKING_X');
	});

	test('works after a summary and after another model answered', async () => {
		mock = await startMockProvider(strict(() => ({ text: 'ok' })));
		await useBuiltIn('deepseek', 'deepseek-v4-pro', '/v1');
		const other: ConversationTurn = {
			id: '1', userPrompt: 'hi', agentResponse: 'hello', timestamp: new Date(),
			modelRef: 'openai/gpt-6-sol',
			modelMessages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
		};
		expect((await runTurn('next', [other], {}, 'earlier work')).output.response).toBe('ok');
	});
});

describe('GLM (Z.ai)', () => {
	test('uses its own endpoint and key and sends reasoning back', async () => {
		mock = await startMockProvider(readsFileFirst);
		await useBuiltIn('zai', 'glm-5.4', '/api/paas/v4');
		const first = await runTurn('read a.txt');
		await runTurn('and now?', [first.turn]);
		const request = mock.chats().at(-1)!;
		expect(request.path).toBe('/api/paas/v4/chat/completions');
		expect(request.body.model).toBe('glm-5.4');
		expect(JSON.stringify(request.body.messages)).toContain('THINKING_X');
	});
});

describe('MiniMax and other Anthropic-format endpoints', () => {
	test('uses /v1/messages, a real output limit, cache points and signed thinking', async () => {
		mock = await startMockProvider(readsFileFirst);
		await useBuiltIn('minimax', 'MiniMax-M3', '/anthropic/v1');
		const first = await runTurn('read a.txt');
		await runTurn('and now?', [first.turn]);
		const { path, headers, body } = mock.chats().at(-1)!;
		expect(path).toBe('/anthropic/v1/messages');
		expect(headers['x-api-key']).toBe('test-key');
		expect(body.max_tokens).toBeGreaterThan(4096);
		expect(body.system[0].cache_control).toEqual({ type: 'ephemeral' });
		expect(JSON.stringify(body.messages).match(/cache_control/g)).toHaveLength(2);
		expect(JSON.stringify(body.messages)).toContain('sig_0');
		expect(JSON.stringify(body.messages)).toContain('SECRET_MARKER');
	});
});

describe('custom base URL', () => {
	test.each([
		['openai', '/v1/chat/completions'],
		['anthropic', '/v1/messages'],
	] as const)('%s format reaches the right path with the saved key', async (api, path) => {
		mock = await startMockProvider(() => ({ text: 'hello from my server' }));
		const saved = await saveCustomProvider({
			name: `My ${api}`, baseUrl: `${mock.origin}/v1`, api, requiresApiKey: true, apiKey: 'my-key', models: 'my-model:64000',
		});
		if (!saved.ok) throw new Error(saved.error);
		activateModel(saved.id, 'my-model');
		const active = await buildActiveModel();
		expect(active.contextWindow).toBe(64_000);
		expect((await runTurn('hi')).output.response).toBe('hello from my server');
		const request = mock.chats()[0]!;
		expect(request.path).toBe(path);
		expect(request.headers.authorization ?? request.headers['x-api-key']).toContain('my-key');
	});

	test('a local server without a key gets no Authorization header', async () => {
		mock = await startMockProvider(() => ({ text: 'ok' }));
		const saved = await saveCustomProvider({ name: 'local', baseUrl: `${mock.origin}/v1`, api: 'openai', requiresApiKey: false });
		if (!saved.ok) throw new Error(saved.error);
		activateModel(saved.id, 'mock-1');
		await runTurn('hi');
		expect(mock.chats()[0]!.headers.authorization).toBeUndefined();
	});
});

describe('long tasks', () => {
	const useSmallModel = async (context: number) => {
		const saved = await saveCustomProvider({
			name: 'small', baseUrl: `${mock.origin}/v1`, api: 'openai', requiresApiKey: false, models: `tiny:${context}`,
		});
		if (!saved.ok) throw new Error(saved.error);
		activateModel(saved.id, 'tiny');
	};

	test('shrinks its context in the middle of a run instead of failing', async () => {
		writeFileSync(join(cwd, 'big.txt'), 'x'.repeat(200).concat('\n').repeat(60));
		mock = await startMockProvider((body, i) => {
			if (!body.stream) return { text: '## Goal\nread files' }; // summary request
			if (i > 24) return { text: 'finished' };
			return { toolCalls: [{ name: 'read', input: { filePath: 'big.txt', offset: i + 1 } }] };
		});
		await useSmallModel(24_000);
		const { output } = await runTurn('go through the file');
		expect(output.response).toBe('finished');
		expect(output.segments.some((s) => s.type === 'notice' && s.message.includes('Context'))).toBe(true);
		const sizes = mock.chats().filter((r) => r.body.stream).map((r) => JSON.stringify(r.body).length / 4);
		expect(Math.max(...sizes)).toBeLessThan(24_000);
	});

	test('recovers when the provider says the context is too long', async () => {
		let hasFailed = false;
		mock = await startMockProvider((body, i) => {
			if (!body.stream) return { text: 'summary of the work' };
			if (i < 2) return { toolCalls: [{ name: 'read', input: { filePath: 'a.txt', offset: i + 1 } }] };
			if (!hasFailed) {
				hasFailed = true;
				return { error: { status: 400, message: "This model's maximum context length is 1000 tokens." } };
			}
			return { text: 'recovered' };
		});
		await useSmallModel(24_000);
		expect((await runTurn('go')).output.response).toBe('recovered');
	});

	test('keeps finished work when the provider fails half-way', async () => {
		mock = await startMockProvider((_b, i) =>
			i === 0
				? { toolCalls: [{ name: 'read', input: { filePath: 'a.txt' } }] }
				: { error: { status: 401, message: 'key revoked' } },
		);
		await useSmallModel(24_000);
		const err = await runTurn('go').catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AgentRunError);
		const partial = recoverPartialOutput(err)!;
		expect(JSON.stringify(partial.messages)).toContain('SECRET_MARKER');
		expect(partial.response).toContain('continue');
	});

	test('stops a model that repeats the same call', async () => {
		mock = await startMockProvider((body) =>
			JSON.stringify(body.messages).includes('exact call several times')
				? { text: 'I am stuck' }
				: { toolCalls: [{ name: 'read', input: { filePath: 'a.txt' } }] },
		);
		await useSmallModel(24_000);
		expect((await runTurn('go')).output.response).toBe('I am stuck');
		expect(mock.chats().length).toBeLessThan(7);
	});
});

test('OpenRouter Claude requests ask for prompt caching', async () => {
	mock = await startMockProvider(() => ({ text: 'ok', inputTokens: 1000, cachedTokens: 800 }));
	await useBuiltIn('openrouter', 'anthropic/claude-sonnet-5-5', '/api/v1');
	const { output } = await runTurn('hi');
	expect(mock.chats()[0]!.body.cache_control).toEqual({ type: 'ephemeral' });
	expect(output.usage?.inputTokenDetails?.cacheReadTokens).toBe(800);
	expect(loadConfig().recentModels).toEqual(['openrouter/anthropic/claude-sonnet-5-5']);
});
