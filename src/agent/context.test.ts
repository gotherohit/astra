import { describe, test, expect, vi, beforeEach } from 'vitest';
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

import {
	buildBoundedMessages,
	compactConversation,
	serializeTurnForCompaction,
	shouldAutoCompact,
	summarizeTurnTools,
	truncateForModel,
} from './context.js';
import { buildSystemPrompt } from './systemPrompt.js';
import type { ConversationTurn } from './types.js';

describe('context & system prompt', () => {
	beforeEach(() => {
		generateTextMock.mockReset();
	});

	test('truncateForModel preserves head and tail with omission notice', () => {
		const big = 'A'.repeat(500) + 'B'.repeat(500);
		const clipped = truncateForModel(big, 200);
		expect(clipped.startsWith('A'.repeat(100))).toBe(true);
		expect(clipped.endsWith('B'.repeat(50))).toBe(true);
		expect(clipped).toContain('omitted for token efficiency');
	});

	test('buildBoundedMessages skips system notices, includes summary, and bounds turns', () => {
		const history: ConversationTurn[] = [
			{ id: '1', userPrompt: '/help', agentResponse: 'help text', timestamp: new Date(), isSystemNotice: true },
			{ id: '2', userPrompt: 'turn 1', agentResponse: 'answer 1', timestamp: new Date() },
			{ id: '3', userPrompt: 'turn 2', agentResponse: 'answer 2', timestamp: new Date() },
			{ id: '4', userPrompt: 'turn 3', agentResponse: 'answer 3', timestamp: new Date() },
		];

		const msgs = buildBoundedMessages(history, 'new question', {
			compactedSummary: 'Earlier we built tools.',
			maxTurns: 2,
		});

		const contents = msgs.map((m) => String(m.content));
		expect(contents.some((c) => c.includes('Earlier we built tools.'))).toBe(true);
		expect(contents.some((c) => c.includes('1 older conversation turn(s) omitted'))).toBe(true);
		expect(contents.some((c) => c === '/help')).toBe(false);
		expect(contents.some((c) => c === 'turn 2')).toBe(true);
		expect(contents.some((c) => c === 'turn 3')).toBe(true);
		expect(contents[contents.length - 1]).toBe('new question');
	});

	test('serializeTurnForCompaction includes tool-call and tool-result traces', () => {
		const serialized = serializeTurnForCompaction({
			id: '1',
			userPrompt: 'Fix bug in App.tsx',
			agentResponse: 'Fixed it.',
			segments: [
				{ type: 'tool-call', toolName: 'edit', input: { filePath: 'src/App.tsx' }, summary: 'src/App.tsx' },
				{ type: 'tool-result', toolName: 'edit', output: 'Edited src/App.tsx: replaced 1 occurrence.' },
			],
			timestamp: new Date(),
		});
		expect(serialized).toContain('Called edit(src/App.tsx)');
		expect(serialized).toContain('Edited src/App.tsx');
	});

	test('shouldAutoCompact triggers only when real turns exceed window and threshold', () => {
		const bigTurn = (id: string): ConversationTurn => ({
			id,
			userPrompt: 'x'.repeat(200),
			agentResponse: 'y'.repeat(200),
			timestamp: new Date(),
		});
		expect(shouldAutoCompact([bigTurn('1'), bigTurn('2')], 500)).toBe(false);
		expect(shouldAutoCompact([bigTurn('1'), bigTurn('2'), bigTurn('3')], 500)).toBe(true);
	});

	test('compactConversation keeps recent turns verbatim, passes focus, and computes savings', async () => {
		generateTextMock.mockResolvedValueOnce({
			text: '## Goal & Constraints\n- Build Astra',
			usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
		});

		const history: ConversationTurn[] = [
			{ id: '1', userPrompt: 'older 1 ' + 'a'.repeat(400), agentResponse: 'resp 1 ' + 'b'.repeat(400), timestamp: new Date() },
			{ id: '2', userPrompt: 'older 2 ' + 'c'.repeat(400), agentResponse: 'resp 2 ' + 'd'.repeat(400), timestamp: new Date() },
			{ id: '3', userPrompt: 'recent 1', agentResponse: 'recent resp 1', timestamp: new Date() },
			{ id: '4', userPrompt: 'recent 2', agentResponse: 'recent resp 2', timestamp: new Date() },
		];

		const res = await compactConversation(history, {} as LanguageModel, {
			focus: 'focus on tools',
		});

		expect(res.compactedTurnCount).toBe(2);
		expect(res.keptTurns.map((t) => t.id)).toEqual(['3', '4']);
		expect(res.savedPercent).toBeGreaterThan(50);
		expect(generateTextMock).toHaveBeenCalledWith(
			expect.objectContaining({
				system: expect.stringContaining('focus on tools'),
			}),
		);
	});

	test('buildSystemPrompt includes cwd and loads workspace project instructions', () => {
		const dir = mkdtempSync(join(tmpdir(), 'astra-prompt-test-'));
		try {
			writeFileSync(join(dir, 'ASTRA.md'), 'Always keep functions small.', 'utf-8');
			const prompt = buildSystemPrompt({ cwd: dir, now: new Date('2026-12-07T00:00:00Z') });
			expect(prompt).toContain(dir);
			expect(prompt).toContain('Project Instructions (ASTRA.md)');
			expect(prompt).toContain('Always keep functions small.');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('buildBoundedMessages emits multimodal image and PDF file parts alongside text attachments', () => {
		const msgs = buildBoundedMessages([], 'Describe these files', {
			attachments: [
				{
					name: 'notes.csv',
					kind: 'text',
					mediaType: 'text/csv',
					text: 'a,b\n1,2\n',
					sizeBytes: 8,
				},
				{
					name: 'chart.png',
					kind: 'image',
					mediaType: 'image/png',
					data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
					sizeBytes: 4,
				},
				{
					name: 'report.pdf',
					kind: 'pdf',
					mediaType: 'application/pdf',
					data: new Uint8Array(Buffer.from('%PDF-1.4', 'utf-8')),
					sizeBytes: 8,
				},
			],
		});
		const last = msgs[msgs.length - 1];
		expect(last?.role).toBe('user');
		expect(Array.isArray(last?.content)).toBe(true);
		const parts = last?.content as Array<{ type: string; text?: string; mediaType?: string }>;
		expect(parts).toHaveLength(3);
		expect(parts[0]?.type).toBe('text');
		expect(parts[0]?.text).toContain('<file name="notes.csv"');
		expect(parts[1]?.type).toBe('image');
		expect(parts[1]?.mediaType).toBe('image/png');
		expect(parts[2]?.type).toBe('file');
		expect(parts[2]?.mediaType).toBe('application/pdf');
	});

	test('summarizeTurnTools & buildBoundedMessages preserve prior-turn tool traces', () => {
		const turn: ConversationTurn = {
			id: 't1',
			userPrompt: 'Check MakeMyTrip Goa packages',
			agentResponse: 'Found 4 packages starting at ₹5,523.',
			segments: [
				{ type: 'tool-call', toolName: 'browser', input: { action: 'goto' }, summary: 'goto makemytrip.com' },
				{ type: 'tool-result', toolName: 'browser', output: 'Loaded page' },
				{ type: 'tool-call', toolName: 'web_search', input: { query: 'goa' }, summary: 'goa packages' },
				{ type: 'tool-result', toolName: 'web_search', output: 'Error', isError: true },
			],
			timestamp: new Date(),
		};

		const summary = summarizeTurnTools(turn);
		expect(summary).toContain('Verified tools executed in this turn');
		expect(summary).toContain('browser(goto makemytrip.com)');
		expect(summary).toContain('web_search(goa packages)');

		const msgs = buildBoundedMessages([turn], 'Compare with Goibibo');
		const assistantMsg = msgs.find((m) => m.role === 'assistant');
		expect(String(assistantMsg?.content)).toContain('Verified tools executed in this turn');
		expect(String(assistantMsg?.content)).toContain('Found 4 packages');
	});
});
