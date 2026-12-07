import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CheckpointManager } from './checkpoints.js';

describe('CheckpointManager (/undo)', () => {
	let workdir: string;

	beforeEach(() => {
		workdir = mkdtempSync(join(tmpdir(), 'astra-ckpt-test-'));
	});

	afterEach(() => {
		rmSync(workdir, { recursive: true, force: true });
	});

	test('restores edited files to pre-turn state and removes newly created files on undo', () => {
		const existingFile = join(workdir, 'app.ts');
		const createdFile = join(workdir, 'new.ts');
		writeFileSync(existingFile, 'const v = 1;\n', 'utf-8');

		const cm = new CheckpointManager();
		cm.beginTurn('Refactor app.ts and add new.ts');

		// Simulate two edits to existingFile in one turn -> must preserve original v = 1
		cm.recordBeforeWrite(existingFile);
		writeFileSync(existingFile, 'const v = 2;\n', 'utf-8');
		cm.recordBeforeWrite(existingFile);
		writeFileSync(existingFile, 'const v = 3;\n', 'utf-8');

		// Simulate creating a brand-new file
		cm.recordBeforeWrite(createdFile);
		writeFileSync(createdFile, 'export const fresh = true;\n', 'utf-8');

		const committed = cm.commitTurn();
		expect(committed).not.toBeNull();
		expect(cm.getCount()).toBe(1);

		const undone = cm.undoLast();
		expect(undone).not.toBeNull();
		expect(undone?.restored).toEqual([existingFile]);
		expect(undone?.removed).toEqual([createdFile]);
		expect(readFileSync(existingFile, 'utf-8')).toBe('const v = 1;\n');
		expect(existsSync(createdFile)).toBe(false);
		expect(cm.getCount()).toBe(0);
		expect(cm.undoLast()).toBeNull();
	});
});
