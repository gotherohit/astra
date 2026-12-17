import { describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	clearProjectMemory,
	deleteProjectMemory,
	formatMemoryForPrompt,
	loadProjectMemory,
	upsertProjectMemory,
} from './index.js';
import { memoryTool } from '../agent/tools/memory.js';

describe('Persistent Project Memory', () => {
	test('creates, updates (dedupes by normalized key), deletes, and clears memories', () => {
		const root = mkdtempSync(join(tmpdir(), 'astra-mem-root-'));
		const cwd = join(root, 'repo-a');
		try {
			expect(loadProjectMemory(cwd, root)).toEqual([]);

			const first = upsertProjectMemory(cwd, 'Test Command', 'Always run npm test -- --run', root);
			expect(first.key).toBe('test-command');
			expect(first.content).toBe('Always run npm test -- --run');

			// Upsert with same normalized key updates in-place instead of duplicating
			const updated = upsertProjectMemory(cwd, 'test-command', 'Run pnpm test', root);
			expect(updated.id).toBe(first.id);
			expect(updated.content).toBe('Run pnpm test');

			const second = upsertProjectMemory(cwd, 'code_style', 'Use strict ESM .js imports', root);
			expect(loadProjectMemory(cwd, root)).toHaveLength(2);

			// Delete by key
			expect(deleteProjectMemory(cwd, 'test-command', root)).toBe(true);
			expect(deleteProjectMemory(cwd, 'does-not-exist', root)).toBe(false);
			expect(loadProjectMemory(cwd, root).map((e) => e.id)).toEqual([second.id]);

			// Delete by id
			expect(deleteProjectMemory(cwd, second.id, root)).toBe(true);
			expect(loadProjectMemory(cwd, root)).toEqual([]);

			// Clear all
			upsertProjectMemory(cwd, 'k1', 'v1', root);
			upsertProjectMemory(cwd, 'k2', 'v2', root);
			expect(clearProjectMemory(cwd, root)).toBe(2);
			expect(loadProjectMemory(cwd, root)).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('isolates memories across different workspaces', () => {
		const root = mkdtempSync(join(tmpdir(), 'astra-mem-iso-'));
		const cwdA = join(root, 'workspace-a');
		const cwdB = join(root, 'workspace-b');
		try {
			upsertProjectMemory(cwdA, 'db', 'Postgres 16', root);
			upsertProjectMemory(cwdB, 'db', 'SQLite 3', root);

			expect(loadProjectMemory(cwdA, root).map((e) => e.content)).toEqual(['Postgres 16']);
			expect(loadProjectMemory(cwdB, root).map((e) => e.content)).toEqual(['SQLite 3']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('rejects empty keys or content and caps prompt formatting budget', () => {
		const root = mkdtempSync(join(tmpdir(), 'astra-mem-fmt-'));
		const cwd = join(root, 'repo');
		try {
			expect(() => upsertProjectMemory(cwd, '   ', 'value', root)).toThrow();
			expect(() => upsertProjectMemory(cwd, 'valid-key', '   ', root)).toThrow();

			expect(formatMemoryForPrompt(loadProjectMemory(cwd, root))).toBe('');

			for (let i = 0; i < 20; i++) {
				upsertProjectMemory(cwd, `fact-${i}`, 'A'.repeat(250), root);
			}
			const formatted = formatMemoryForPrompt(loadProjectMemory(cwd, root));
			expect(formatted).toContain('- **fact-0**:');
			expect(formatted.length).toBeLessThanOrEqual(3_000);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('project_memory tool supports save, list, delete, and validates missing args', async () => {
		const cwd = mkdtempSync(join(tmpdir(), 'astra-mem-tool-'));
		try {
			const missing = await memoryTool.run({ action: 'save', key: 'only-key' }, { cwd });
			expect(String(missing)).toContain('Error:');

			const saved = await memoryTool.run(
				{ action: 'save', key: 'deploy-target', content: 'Cloudflare Workers' },
				{ cwd },
			);
			expect(String(saved)).toContain('Saved project memory "deploy-target"');

			const listed = await memoryTool.run({ action: 'list' }, { cwd });
			expect(String(listed)).toContain('deploy-target');
			expect(String(listed)).toContain('Cloudflare Workers');

			const deleted = await memoryTool.run({ action: 'delete', key: 'deploy-target' }, { cwd });
			expect(String(deleted)).toContain('Deleted project memory');
		} finally {
			clearProjectMemory(cwd);
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
