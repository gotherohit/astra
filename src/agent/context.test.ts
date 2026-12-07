import { describe, test, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildBoundedMessages, truncateForModel } from './context.js';
import { buildSystemPrompt } from './systemPrompt.js';
import type { ConversationTurn } from './types.js';

describe('context & system prompt', () => {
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
});
