import { describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverCustomCommands, expandCustomCommand } from './custom.js';

describe('Custom Slash Commands', () => {
	test('discovers workspace and global .md commands, with workspace overriding global', () => {
		const root = mkdtempSync(join(tmpdir(), 'astra-cmd-test-'));
		const cwd = join(root, 'project');
		const globalDir = join(root, 'global-commands');
		const localDir = join(cwd, '.astra', 'commands');

		mkdirSync(globalDir, { recursive: true });
		mkdirSync(localDir, { recursive: true });

		try {
			writeFileSync(
				join(globalDir, 'review.md'),
				'---\ndescription: Global review\n---\nReview $ARGUMENTS globally.',
				'utf-8',
			);
			writeFileSync(
				join(globalDir, 'notes.txt'),
				'Should be ignored because not .md',
				'utf-8',
			);
			writeFileSync(
				join(localDir, 'review.md'),
				'---\ndescription: "Project PR review"\n---\nInspect $1 against $2.',
				'utf-8',
			);
			writeFileSync(
				join(localDir, 'ship.md'),
				'# Ship release\nRun build, tests, and publish.',
				'utf-8',
			);

			const cmds = discoverCustomCommands(cwd, globalDir);
			expect(cmds.map((c) => c.name)).toEqual(['review', 'ship']);

			const review = cmds.find((c) => c.name === 'review')!;
			expect(review.scope).toBe('workspace');
			expect(review.description).toBe('Project PR review');

			const ship = cmds.find((c) => c.name === 'ship')!;
			expect(ship.description).toBe('Ship release');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('expands $ARGUMENTS, positional $1/$2, and appends fallback args when no placeholder exists', () => {
		const base = {
			name: 'test',
			command: '/test',
			description: 'desc',
			scope: 'workspace' as const,
			filePath: '/tmp/test.md',
		};

		expect(
			expandCustomCommand({ ...base, template: 'Audit $ARGUMENTS thoroughly.' }, 'src/auth.ts'),
		).toBe('Audit src/auth.ts thoroughly.');

		expect(
			expandCustomCommand({ ...base, template: 'Compare $1 with $2.' }, 'main feat/v2'),
		).toBe('Compare main with feat/v2.');

		expect(
			expandCustomCommand({ ...base, template: 'Run full checklist.' }, 'focus on perf'),
		).toBe('Run full checklist.\n\nAdditional context: focus on perf');

		expect(
			expandCustomCommand({ ...base, template: 'Run full checklist.' }, ''),
		).toBe('Run full checklist.');
	});
});
