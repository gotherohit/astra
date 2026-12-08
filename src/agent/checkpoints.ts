import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface FileSnapshot {
	filePath: string;
	existed: boolean;
	content: string | null;
}

export interface TurnCheckpoint {
	id: string;
	turnId?: string;
	label: string;
	timestamp: Date;
	snapshots: FileSnapshot[];
}

export interface UndoResult {
	checkpoint: TurnCheckpoint;
	revertedCount: number;
	restored: string[];
	removed: string[];
	errors: string[];
}

/**
 * Tracks pre-modification file snapshots per turn so `/undo` can cleanly revert
 * all `write` and `edit` changes from the latest agent turn.
 */
export class CheckpointManager {
	private readonly history: TurnCheckpoint[] = [];
	private activeSnapshots: Map<string, FileSnapshot> | null = null;
	private activeLabel = '';

	beginTurn(label: string): void {
		this.activeSnapshots = new Map();
		this.activeLabel = label.replace(/\s+/g, ' ').trim().slice(0, 60);
	}

	/**
	 * Records the original state of `absPath` BEFORE the first mutation in the active turn.
	 * Subsequent edits to the same file in the same turn preserve the original pre-turn state.
	 */
	recordBeforeWrite(absPath: string): void {
		if (this.activeSnapshots === null) return;
		const key = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
		if (this.activeSnapshots.has(key)) return;

		if (existsSync(absPath)) {
			try {
				this.activeSnapshots.set(key, {
					filePath: absPath,
					existed: true,
					content: readFileSync(absPath, 'utf-8'),
				});
			} catch {
				// Ignore unreadable binary files
			}
		} else {
			this.activeSnapshots.set(key, {
				filePath: absPath,
				existed: false,
				content: null,
			});
		}
	}

	commitTurn(): TurnCheckpoint | null {
		if (this.activeSnapshots === null) return null;
		const snapshots = [...this.activeSnapshots.values()];
		this.activeSnapshots = null;
		if (snapshots.length === 0) return null;

		const checkpoint: TurnCheckpoint = {
			id: crypto.randomUUID(),
			label: this.activeLabel || 'Agent edit',
			timestamp: new Date(),
			snapshots,
		};
		this.history.push(checkpoint);
		// Keep last 20 checkpoints bounded in memory
		if (this.history.length > 20) {
			this.history.shift();
		}
		return checkpoint;
	}

	getCount(): number {
		return this.history.length;
	}

	list(): TurnCheckpoint[] {
		return [...this.history];
	}

	/**
	 * Associates the most recently committed checkpoint with a UI/session turn ID
	 * so users can trigger per-turn rollback ("Restore before this turn").
	 */
	tagLatestTurn(turnId: string): void {
		const last = this.history[this.history.length - 1];
		if (last && last.turnId === undefined) {
			last.turnId = turnId;
		}
	}

	clear(): void {
		this.history.length = 0;
		this.activeSnapshots = null;
	}

	private applyRollback(
		checkpoint: TurnCheckpoint,
		restored: Set<string>,
		removed: Set<string>,
		errors: string[],
	): void {
		for (const snap of checkpoint.snapshots) {
			try {
				if (snap.existed && snap.content !== null) {
					mkdirSync(dirname(snap.filePath), { recursive: true });
					writeFileSync(snap.filePath, snap.content, 'utf-8');
					restored.add(snap.filePath);
					removed.delete(snap.filePath);
				} else if (!snap.existed && existsSync(snap.filePath)) {
					rmSync(snap.filePath, { force: true });
					removed.add(snap.filePath);
					restored.delete(snap.filePath);
				}
			} catch (err) {
				errors.push(
					`${snap.filePath}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	/**
	 * Reverts the most recent checkpointed turn: restores edited files and removes newly created ones.
	 */
	undoLast(): UndoResult | null {
		const checkpoint = this.history.pop();
		if (!checkpoint) return null;

		const restored = new Set<string>();
		const removed = new Set<string>();
		const errors: string[] = [];
		this.applyRollback(checkpoint, restored, removed, errors);

		return {
			checkpoint,
			revertedCount: 1,
			restored: [...restored],
			removed: [...removed],
			errors,
		};
	}

	/**
	 * Reverts from the newest checkpoint backward up to and including `checkpointId`,
	 * restoring workspace files to their exact state right before that turn ran.
	 */
	restoreBeforeCheckpoint(checkpointId: string): UndoResult | null {
		const targetIdx = this.history.findIndex((c) => c.id === checkpointId);
		if (targetIdx === -1) return null;

		const target = this.history[targetIdx]!;
		const toRevert = this.history.splice(targetIdx);
		const restored = new Set<string>();
		const removed = new Set<string>();
		const errors: string[] = [];

		// Roll back strictly in reverse chronological order
		for (let i = toRevert.length - 1; i >= 0; i--) {
			this.applyRollback(toRevert[i]!, restored, removed, errors);
		}

		return {
			checkpoint: target,
			revertedCount: toRevert.length,
			restored: [...restored],
			removed: [...removed],
			errors,
		};
	}
}
