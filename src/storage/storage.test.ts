import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendPromptHistory, loadPromptHistory, orderForRecall } from './promptHistory.js';
import {
	deleteSession,
	getProjectKey,
	listSessions,
	loadSession,
	saveSession,
} from './sessions.js';
import type { ConversationTurn } from '../agent/types.js';

describe('storage: promptHistory & per-folder sessions', () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), 'astra-storage-test-'));
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	test('two open windows keep each other\'s prompts', () => {
		const file = join(tempRoot, 'shared-history.json');
		const first = appendPromptHistory('from window one', [], file);
		appendPromptHistory('from window two', [], file);
		appendPromptHistory('window one again', first, file);
		expect(loadPromptHistory(file)).toEqual(['from window one', 'from window two', 'window one again']);
	});

	test('recall offers the current session first and leaves out commands that end a session', () => {
		const order = orderForRecall(['old', 'mine 1', 'other', '/model', '/exit', '/clear'], ['mine 1', 'mine 2']);
		expect(order).toEqual(['old', 'other', '/model', 'mine 1', 'mine 2']);
	});

	test('promptHistory persists prompts across loads and skips consecutive duplicates', () => {
		const histFile = join(tempRoot, 'history.json');
		expect(loadPromptHistory(histFile)).toEqual([]);

		appendPromptHistory('first prompt', undefined, histFile);
		appendPromptHistory('first prompt', undefined, histFile);
		appendPromptHistory('  second prompt  ', undefined, histFile);

		expect(loadPromptHistory(histFile)).toEqual(['first prompt', 'second prompt']);
	});

	test('a tool call saved without any input does not make its session disappear', () => {
		const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, turns: 1 };
		const turn: ConversationTurn = {
			id: 't1',
			userPrompt: 'hi',
			agentResponse: 'done',
			segments: [{ type: 'tool-call', toolName: 'process', input: undefined }],
			timestamp: new Date(),
		};
		saveSession({ id: 's1', cwd: tempRoot, createdAt: new Date(), usage, turns: [turn] }, tempRoot);
		expect(listSessions(tempRoot, tempRoot)).toHaveLength(1);
		expect(loadSession(tempRoot, 's1', tempRoot)?.turns).toHaveLength(1);
	});

	test('sessions are scoped strictly per workspace folder and round-trip turns + segments + summary', () => {
		const sessionsRoot = join(tempRoot, 'sessions');
		const folderA = join(tempRoot, 'project-alpha');
		const folderB = join(tempRoot, 'project-beta');

		expect(getProjectKey(folderA)).not.toBe(getProjectKey(folderB));

		const turn: ConversationTurn = {
			id: 't1',
			userPrompt: 'Build a Mario game demo',
			agentResponse: 'Created mario.html',
			segments: [
				{ type: 'tool-call', toolName: 'write', input: { filePath: 'mario.html' }, summary: 'mario.html' },
				{ type: 'tool-result', toolName: 'write', output: 'Wrote 1200 bytes' },
				{ type: 'text', text: 'Created mario.html' },
			],
			usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
			durationMs: 1200,
			timestamp: new Date('2026-12-07T10:00:00Z'),
		};

		// System-notice-only sessions are not saved as empty ghost files
		expect(
			saveSession(
				{
					id: 'ghost',
					cwd: folderA,
					turns: [
						{
							id: 'n1',
							userPrompt: '/help',
							agentResponse: 'help',
							timestamp: new Date(),
							isSystemNotice: true,
						},
					],
					usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
				},
				sessionsRoot,
			),
		).toBe(false);

		expect(
			saveSession(
				{
					id: 'sess-1',
					cwd: folderA,
					turns: [turn],
					compactedSummary: '## Goal\nMario demo',
					usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, turns: 1 },
				},
				sessionsRoot,
			),
		).toBe(true);

		const listA = listSessions(folderA, sessionsRoot);
		const listB = listSessions(folderB, sessionsRoot);
		expect(listA).toHaveLength(1);
		expect(listA[0]?.title).toBe('Build a Mario game demo');
		expect(listA[0]?.hasSummary).toBe(true);
		expect(listB).toHaveLength(0);

		const loaded = loadSession(folderA, 'sess-1', sessionsRoot);
		expect(loaded).not.toBeNull();
		expect(loaded?.compactedSummary).toBe('## Goal\nMario demo');
		expect(loaded?.turns[0]?.segments).toHaveLength(3);
		expect(loaded?.turns[0]?.timestamp).toBeInstanceOf(Date);

		// Re-saving after compacting all turns keeps original title & compactedSummary
		expect(
			saveSession(
				{
					id: 'sess-1',
					cwd: folderA,
					turns: [],
					compactedSummary: '## Goal\nMario demo compacted',
					usage: { inputTokens: 120, outputTokens: 60, totalTokens: 180, turns: 1 },
				},
				sessionsRoot,
			),
		).toBe(true);
		const afterCompact = loadSession(folderA, 'sess-1', sessionsRoot);
		expect(afterCompact?.title).toBe('Build a Mario game demo');
		expect(afterCompact?.compactedSummary).toBe('## Goal\nMario demo compacted');
		expect(afterCompact?.turns).toEqual([]);

		expect(deleteSession(folderA, 'sess-1', sessionsRoot)).toBe(true);
		expect(listSessions(folderA, sessionsRoot)).toHaveLength(0);
	});
});
