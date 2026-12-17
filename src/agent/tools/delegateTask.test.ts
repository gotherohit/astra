import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LanguageModel } from 'ai';

const generateTextMock = vi.fn();

vi.mock('ai', async (importOriginal) => {
	const actual = await importOriginal<typeof import('ai')>();
	return {
		...actual,
		generateText: (...args: unknown[]) => generateTextMock(...args),
	};
});

import { delegateTaskTool } from './delegateTask.js';

describe('delegate_task parallel subagents tool', () => {
	let cwd: string;
	const fakeModel = {} as LanguageModel;

	beforeEach(() => {
		generateTextMock.mockReset();
		cwd = mkdtempSync(join(tmpdir(), 'astra-subagent-test-'));
		writeFileSync(join(cwd, 'alpha.ts'), 'export const alpha = 42;\n', 'utf-8');
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	test('fans out multiple subtasks concurrently and executes read-only tools inside workspace', async () => {
		generateTextMock.mockImplementation(async (opts: { system?: string; messages?: Array<{ role: string }> }) => {
			const isWorkerA = String(opts.system ?? '').includes('"worker-a"');
			const msgCount = opts.messages?.length ?? 0;

			if (isWorkerA && msgCount === 1) {
				return {
					text: '',
					toolCalls: [{ toolCallId: 'tc-a', toolName: 'read', input: { filePath: 'alpha.ts' } }],
					response: { messages: [] },
				};
			}
			if (isWorkerA) {
				return {
					text: 'alpha exports 42',
					toolCalls: [],
					response: { messages: [] },
				};
			}
			return {
				text: 'worker-b completed independently',
				toolCalls: [],
				response: { messages: [] },
			};
		});

		const progressEvents: string[] = [];
		const output = await delegateTaskTool.run(
			{
				tasks: [
					{ id: 'worker-a', goal: 'Inspect alpha.ts' },
					{ id: 'worker-b', goal: 'Summarize architecture' },
				],
			},
			{ cwd, model: fakeModel, onProgress: (detail) => progressEvents.push(detail) },
		);

		expect(String(output)).toContain('### Worker: worker-a');
		expect(String(output)).toContain('alpha exports 42');
		expect(String(output)).toContain('### Worker: worker-b');
		expect(String(output)).toContain('worker-b completed independently');
		expect(progressEvents.some((e) => e.includes('worker-a') && e.includes('read'))).toBe(true);
		expect(progressEvents[progressEvents.length - 1]).toContain('2/2 done');
	});

	test('blocks workers from reading outside the workspace and isolates worker failures', async () => {
		let capturedOutsideToolResult = '';
		generateTextMock.mockImplementation(async (opts: { system?: string; messages?: Array<{ role: string; content: unknown }> }) => {
			const sys = String(opts.system ?? '');
			if (sys.includes('"failing-worker"')) {
				throw new Error('simulated model timeout');
			}
			const msgCount = opts.messages?.length ?? 0;
			if (msgCount === 1) {
				return {
					text: '',
					toolCalls: [{ toolCallId: 'tc-esc', toolName: 'read', input: { filePath: '../../etc/passwd' } }],
					response: { messages: [] },
				};
			}
			capturedOutsideToolResult = JSON.stringify(opts.messages);
			return {
				text: 'Denied outside access as expected.',
				toolCalls: [],
				response: { messages: [] },
			};
		});

		const output = await delegateTaskTool.run(
			{
				tasks: [
					{ id: 'boundary-worker', goal: 'Try reading outside workspace' },
					{ id: 'failing-worker', goal: 'Fail cleanly' },
				],
			},
			{ cwd, model: fakeModel },
		);

		expect(capturedOutsideToolResult).toContain('cannot read outside workspace');
		expect(String(output)).toContain('Denied outside access as expected.');
		expect(String(output)).toContain('simulated model timeout');
	});

	test('returns clear error when no active model is provided', async () => {
		const output = await delegateTaskTool.run(
			{ tasks: [{ id: 'solo', goal: 'Check files' }] },
			{ cwd },
		);
		expect(String(output)).toContain('Error: No active model available');
	});
});
