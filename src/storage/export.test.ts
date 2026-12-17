import { describe, expect, test } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportSessionToMarkdown, saveExportedSession } from './export.js';

describe('Markdown Session Export', () => {
	test('formats session metadata, cost, compacted memory, tool traces, and skips system notices', () => {
		const md = exportSessionToMarkdown({
			id: 'abcdef12-3456-7890',
			cwd: '/workspace/demo',
			title: 'Refactor Auth',
			createdAt: new Date('2026-12-17T10:00:00Z'),
			compactedSummary: 'We migrated auth to JWT.',
			modelId: 'claude-sonnet-4-5',
			providerId: 'anthropic',
			usage: { inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000, turns: 1 },
			turns: [
				{
					id: 'n1',
					userPrompt: '/help',
					agentResponse: 'help text',
					timestamp: new Date(),
					isSystemNotice: true,
				},
				{
					id: 't1',
					userPrompt: 'Check auth.ts',
					agentResponse: 'Auth looks solid.',
					durationMs: 2400,
					usage: { inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 },
					segments: [
						{ type: 'tool-call', toolName: 'read', input: { filePath: 'auth.ts' }, summary: 'auth.ts' },
						{ type: 'tool-result', toolName: 'read', output: 'export const ok = true;' },
					],
					timestamp: new Date(),
				},
			],
		});

		expect(md).toContain('# Refactor Auth');
		expect(md).toContain('anthropic/claude-sonnet-4-5');
		expect(md).toContain('est. $0.060');
		expect(md).toContain('## Compacted Working Memory');
		expect(md).toContain('We migrated auth to JWT.');
		expect(md).toContain('<summary>Tools used (1)</summary>');
		expect(md).toContain('`read` — auth.ts');
		expect(md).toContain('Auth looks solid.');
		expect(md).not.toContain('help text');
	});

	test('saveExportedSession writes a timestamped .md file to targetDir', () => {
		const dir = mkdtempSync(join(tmpdir(), 'astra-export-test-'));
		try {
			const { filePath, markdown } = saveExportedSession(
				{
					id: '12345678',
					cwd: dir,
					createdAt: new Date(),
					usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
					turns: [],
				},
				dir,
			);
			expect(existsSync(filePath)).toBe(true);
			expect(filePath.endsWith('.md')).toBe(true);
			expect(readFileSync(filePath, 'utf-8')).toBe(markdown);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
