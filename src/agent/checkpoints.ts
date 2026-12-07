import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface FileSnapshot {
	filePath: string;
	existed: boolean;
	content: string | null;
}

export interface TurnCheckpoint {
	id: string;
	label: string;
	timestamp: Date;
	snapshots: FileSnapshot[];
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

	clear(): void {
		this.history.length = 0;
		this.activeSnapshots = null;
	}

	/**
	 * Reverts the most recent checkpointed turn: restores edited files and removes newly created ones.
	 */
	undoLast(): {
		checkpoint: TurnCheckpoint;
		restored: string[];
		removed: string[];
		errors: string[];
	} | null {
		const checkpoint = this.history.pop();
		if (!checkpoint) return null;

		const restored: string[] = [];
		const removed: string[] = [];
		const errors: string[] = [];

		for (const snap of checkpoint.snapshots) {
			try {
				if (snap.existed && snap.content !== null) {
					mkdirSync(dirname(snap.filePath), { recursive: true });
					writeFileSync(snap.filePath, snap.content, 'utf-8');
					restored.push(snap.filePath);
				} else if (!snap.existed && existsSync(snap.filePath)) {
					rmSync(snap.filePath, { force: true });
					removed.push(snap.filePath);
				}
			} catch (err) {
				errors.push(
					`${snap.filePath}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		return { checkpoint, restored, removed, errors };
	}
}
