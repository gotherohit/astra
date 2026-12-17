import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LanguageModel } from 'ai';

const streamTextMock = vi.fn();

vi.mock('ai', async (importOriginal) => {
	const actual = await importOriginal<typeof import('ai')>();
	return {
		...actual,
		streamText: (...args: unknown[]) => streamTextMock(...args),
	};
});

import { AstraAgent } from './AstraAgent.js';

function makeStreamResult(opts: {
	chunks: string[];
	toolCalls?: Array<{ toolCallId: string; toolName: string; input: unknown }>;
	inputTokens?: number;
	outputTokens?: number;
}) {
	async function* textStream() {
		for (const c of opts.chunks) {
			yield c;
		}
	}
	const inputTokens = opts.inputTokens ?? 10;
	const outputTokens = opts.outputTokens ?? 5;
	return {
		textStream: textStream(),
		toolCalls: Promise.resolve(opts.toolCalls ?? []),
		usage: Promise.resolve({
			inputTokens,
			outputTokens,
			totalTokens: inputTokens + outputTokens,
		}),
		responseMessages: Promise.resolve([
			{ role: 'assistant', content: opts.chunks.join('') },
		]),
	};
}

describe('AstraAgent', () => {
	let workdir: string;
	const fakeModel = {} as LanguageModel;

	beforeEach(() => {
		streamTextMock.mockReset();
		workdir = mkdtempSync(join(tmpdir(), 'astra-agent-test-'));
		writeFileSync(join(workdir, 'a.txt'), 'hello from a', 'utf-8');
	});

	afterEach(() => {
		rmSync(workdir, { recursive: true, force: true });
	});

	test('runs tool loop, aggregates usage, and preserves segments', async () => {
		streamTextMock
			.mockReturnValueOnce(
				makeStreamResult({
					chunks: ['Checking file...'],
					toolCalls: [{ toolCallId: 'c1', toolName: 'read', input: { filePath: 'a.txt' } }],
					inputTokens: 20,
					outputTokens: 10,
				}),
			)
			.mockReturnValueOnce(
				makeStreamResult({
					chunks: ['It says ', 'hello from a.'],
					toolCalls: [],
					inputTokens: 40,
					outputTokens: 15,
				}),
			);

		const agent = new AstraAgent();
		let streamed = '';
		const output = await agent.run(
			{ prompt: 'read a.txt', conversationHistory: [] },
			{
				model: fakeModel,
				cwd: workdir,
				onToken: (d) => {
					streamed += d;
				},
			},
		);

		expect(output.response).toBe('It says hello from a.');
		expect(streamed).toBe('Checking file...It says hello from a.');
		expect(output.usage?.totalTokens).toBe(85);
		expect(output.segments.some((s) => s.type === 'tool-call' && s.toolName === 'read')).toBe(true);
		expect(output.segments.some((s) => s.type === 'tool-result' && s.output.includes('hello from a'))).toBe(true);
	});

	test('enforces permission denial before running mutating tools', async () => {
		streamTextMock
			.mockReturnValueOnce(
				makeStreamResult({
					chunks: [],
					toolCalls: [
						{
							toolCallId: 'w1',
							toolName: 'write',
							input: { filePath: 'blocked.txt', content: 'nope' },
						},
					],
				}),
			)
			.mockReturnValueOnce(
				makeStreamResult({
					chunks: ['Understood, I did not write the file.'],
					toolCalls: [],
				}),
			);

		const agent = new AstraAgent();
		const onPermissionRequest = vi.fn().mockResolvedValue('deny');

		const output = await agent.run(
			{ prompt: 'create blocked.txt', conversationHistory: [] },
			{
				model: fakeModel,
				cwd: workdir,
				onToken: () => {},
				onPermissionRequest,
			},
		);

		expect(onPermissionRequest).toHaveBeenCalledTimes(1);
		expect(existsSync(join(workdir, 'blocked.txt'))).toBe(false);
		expect(output.response).toBe('Understood, I did not write the file.');
	});

	test('handles AbortSignal cancellation cleanly', async () => {
		const controller = new AbortController();
		controller.abort();

		const agent = new AstraAgent();
		const output = await agent.run(
			{ prompt: 'hello', conversationHistory: [] },
			{
				model: fakeModel,
				cwd: workdir,
				signal: controller.signal,
				onToken: () => {},
			},
		);

		expect(output.aborted).toBe(true);
		expect(output.response).toContain('Cancelled');
		expect(streamTextMock).not.toHaveBeenCalled();
	});

	test('surfaces underlying stream onError instead of generic NoOutputGeneratedError', async () => {
		const apiErr = Object.assign(new Error('You have no credits remaining.'), {
			statusCode: 429,
		});

		streamTextMock.mockImplementationOnce((opts: { onError?: (e: { error: unknown }) => void }) => {
			opts.onError?.({ error: apiErr });
			return {
				textStream: (async function* () {})(),
				toolCalls: Promise.reject(new Error('AI_NoOutputGeneratedError')),
				usage: Promise.reject(new Error('AI_NoOutputGeneratedError')),
				responseMessages: Promise.reject(new Error('AI_NoOutputGeneratedError')),
			};
		});

		const agent = new AstraAgent();
		await expect(
			agent.run(
				{ prompt: 'hi', conversationHistory: [] },
				{ model: fakeModel, cwd: workdir, onToken: () => {} },
			),
		).rejects.toThrow('You have no credits remaining.');
	});

	test('emits live reasoning and tool-input preparation activity from fullStream', async () => {
		async function* fullStream() {
			yield { type: 'reasoning-start', id: 'r1' };
			yield { type: 'reasoning-delta', id: 'r1', text: 'Designing Mario game loop...' };
			yield { type: 'tool-input-start', id: 't1', toolName: 'write' };
			yield { type: 'tool-input-delta', id: 't1', delta: '{"filePath":"mario.html","content":"<html>"}' };
			yield { type: 'text-delta', text: 'Done!' };
		}

		streamTextMock.mockReturnValueOnce({
			fullStream: fullStream(),
			textStream: (async function* () {})(),
			toolCalls: Promise.resolve([]),
			usage: Promise.resolve({ inputTokens: 10, outputTokens: 10, totalTokens: 20 }),
			responseMessages: Promise.resolve([{ role: 'assistant', content: 'Done!' }]),
		});

		const activities: string[] = [];
		const agent = new AstraAgent();
		const output = await agent.run(
			{ prompt: 'create mario game', conversationHistory: [] },
			{
				model: fakeModel,
				cwd: workdir,
				onToken: () => {},
				onActivity: (a) => activities.push(a.phase),
			},
		);

		expect(output.response).toBe('Done!');
		expect(activities).toContain('connecting');
		expect(activities).toContain('reasoning');
		expect(activities).toContain('preparing-tool');
	});

	test('automatically retries without providerOptions when a legacy model rejects effort options', async () => {
		const unsupportedErr = Object.assign(
			new Error("Unsupported parameter: 'reasoning.effort' is not supported for gpt-4o."),
			{ statusCode: 400 },
		);

		streamTextMock
			.mockImplementationOnce((opts: { onError?: (e: { error: unknown }) => void; providerOptions?: unknown }) => {
				expect(opts.providerOptions).toBeDefined();
				opts.onError?.({ error: unsupportedErr });
				return {
					fullStream: (async function* () {})(),
					textStream: (async function* () {})(),
					toolCalls: Promise.resolve([]),
					usage: Promise.resolve({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
					responseMessages: Promise.resolve([]),
				};
			})
			.mockImplementationOnce((opts: { providerOptions?: unknown }) => {
				expect(opts.providerOptions).toBeUndefined();
				return makeStreamResult({ chunks: ['Fallback worked!'], toolCalls: [] });
			});

		const agent = new AstraAgent();
		const output = await agent.run(
			{ prompt: 'hello', conversationHistory: [] },
			{
				model: fakeModel,
				providerOptions: { openai: { reasoningEffort: 'medium' } },
				cwd: workdir,
				onToken: () => {},
			},
		);

		expect(output.response).toBe('Fallback worked!');
		expect(output.segments.some((s) => s.type === 'notice' && s.message.includes('not supported'))).toBe(true);
		expect(streamTextMock).toHaveBeenCalledTimes(2);
	});

	test('planMode strictly blocks mutating tools while allowing read-only tools', async () => {
		streamTextMock
			.mockReturnValueOnce(
				makeStreamResult({
					chunks: [],
					toolCalls: [
						{ toolCallId: 'r1', toolName: 'read', input: { filePath: 'a.txt' } },
						{
							toolCallId: 'w1',
							toolName: 'write',
							input: { filePath: 'should-not-exist.txt', content: 'blocked' },
						},
					],
				}),
			)
			.mockReturnValueOnce(
				makeStreamResult({
					chunks: ['Here is my read-only implementation plan.'],
					toolCalls: [],
				}),
			);

		const agent = new AstraAgent();
		const output = await agent.run(
			{ prompt: 'Plan changes to a.txt', conversationHistory: [] },
			{
				model: fakeModel,
				cwd: workdir,
				planMode: true,
				onToken: () => {},
			},
		);

		expect(existsSync(join(workdir, 'should-not-exist.txt'))).toBe(false);
		expect(output.segments.some((s) => s.type === 'tool-result' && s.toolName === 'read' && s.output.includes('hello from a'))).toBe(true);
		expect(output.segments.some((s) => s.type === 'tool-result' && s.toolName === 'write' && s.isError && s.output.includes('Plan Mode is active'))).toBe(true);
		expect(output.response).toBe('Here is my read-only implementation plan.');
	});
});
