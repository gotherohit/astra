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

	test('restoreBeforeCheckpoint rolls back multiple turns in reverse order cleanly', () => {
		const fileA = join(workdir, 'a.ts');
		const fileB = join(workdir, 'b.ts');
		writeFileSync(fileA, 'v0\n', 'utf-8');

		const cm = new CheckpointManager();

		// Turn 1 edits fileA -> v1
		cm.beginTurn('Turn 1');
		cm.recordBeforeWrite(fileA);
		writeFileSync(fileA, 'v1\n', 'utf-8');
		const ck1 = cm.commitTurn()!;
		cm.tagLatestTurn('turn-1');

		// Turn 2 edits fileA -> v2 and creates fileB
		cm.beginTurn('Turn 2');
		cm.recordBeforeWrite(fileA);
		writeFileSync(fileA, 'v2\n', 'utf-8');
		cm.recordBeforeWrite(fileB);
		writeFileSync(fileB, 'created-in-2\n', 'utf-8');
		const ck2 = cm.commitTurn()!;
		cm.tagLatestTurn('turn-2');

		// Turn 3 edits fileA -> v3 and fileB -> modified-in-3
		cm.beginTurn('Turn 3');
		cm.recordBeforeWrite(fileA);
		writeFileSync(fileA, 'v3\n', 'utf-8');
		cm.recordBeforeWrite(fileB);
		writeFileSync(fileB, 'modified-in-3\n', 'utf-8');
		cm.commitTurn();
		cm.tagLatestTurn('turn-3');

		expect(ck1.turnId).toBe('turn-1');
		expect(ck2.turnId).toBe('turn-2');
		expect(cm.getCount()).toBe(3);

		// Restore before Turn 2 -> undoes Turn 3 and Turn 2, preserves Turn 1!
		const res = cm.restoreBeforeCheckpoint(ck2.id);
		expect(res).not.toBeNull();
		expect(res?.revertedCount).toBe(2);
		expect(readFileSync(fileA, 'utf-8')).toBe('v1\n');
		expect(existsSync(fileB)).toBe(false);
		expect(cm.getCount()).toBe(1);
	});
});
