import { killProcessTree, OutputBuffer, spawnShellCommand } from './shell.js';
import type { SandboxMode } from '../config/config.js';
import type { ChildProcess } from 'node:child_process';

/** Long-running commands (dev servers, watchers) that outlive a single tool call. */

const MAX_RUNNING = 10;
const MAX_FINISHED_KEPT = 20;

interface Entry {
	id: string;
	command: string;
	child: ChildProcess;
	output: OutputBuffer;
	startedAt: number;
	status: string;
	isRunning: boolean;
	done: Promise<void>;
}

export interface BackgroundProcessInfo {
	id: string;
	command: string;
	status: string;
	isRunning: boolean;
	seconds: number;
}

class BackgroundProcesses {
	private readonly entries = new Map<string, Entry>();
	private nextId = 1;
	private hasExitHook = false;

	start(command: string, options: { cwd: string; workspace: string; sandbox?: SandboxMode }): string {
		if (this.list().filter((p) => p.isRunning).length >= MAX_RUNNING) {
			throw new Error(`${MAX_RUNNING} background commands are already running. Stop one first.`);
		}
		this.installExitHook();
		const { child } = spawnShellCommand(command, options);
		const id = `bg${this.nextId++}`;
		const output = new OutputBuffer();
		for (const stream of [child.stdout, child.stderr]) {
			stream?.setEncoding('utf8');
			stream?.on('data', (chunk: string) => output.append(chunk));
		}
		const entry: Entry = {
			id,
			command,
			child,
			output,
			startedAt: Date.now(),
			status: 'running',
			isRunning: true,
			done: Promise.resolve(),
		};
		entry.done = new Promise<void>((resolve) => {
			const finish = (status: string) => {
				if (!entry.isRunning) return;
				entry.isRunning = false;
				entry.status = status;
				resolve();
			};
			child.on('error', (err) => finish(`failed to start: ${err.message}`));
			child.on('exit', (code, signal) => finish(signal ? `stopped (${signal})` : `exited with code ${code}`));
		});
		this.entries.set(id, entry);
		for (const old of [...this.entries.values()].filter((e) => !e.isRunning).slice(0, -MAX_FINISHED_KEPT)) {
			this.entries.delete(old.id);
		}
		return id;
	}

	list(): BackgroundProcessInfo[] {
		return [...this.entries.values()].map((e) => ({
			id: e.id,
			command: e.command,
			status: e.status,
			isRunning: e.isRunning,
			seconds: Math.round((Date.now() - e.startedAt) / 1000),
		}));
	}

	/** New output since the last read; waits up to `waitMs` for the command to finish. */
	async read(
		id: string,
		waitMs = 0,
		signal?: AbortSignal,
	): Promise<{ status: string; output: string } | null> {
		const entry = this.entries.get(id);
		if (!entry) return null;
		if (waitMs > 0 && entry.isRunning && !signal?.aborted) {
			await new Promise<void>((resolve) => {
				const finish = () => {
					clearTimeout(timer);
					signal?.removeEventListener('abort', finish);
					resolve();
				};
				const timer = setTimeout(finish, waitMs);
				signal?.addEventListener('abort', finish, { once: true });
				void entry.done.then(finish);
			});
		}
		return { status: entry.status, output: entry.output.readNew() };
	}

	async stop(id: string): Promise<boolean> {
		const entry = this.entries.get(id);
		if (!entry) return false;
		if (entry.isRunning) {
			killProcessTree(entry.child);
			await Promise.race([entry.done, new Promise((r) => setTimeout(r, 4000))]);
		}
		return true;
	}

	async stopAll(): Promise<void> {
		await Promise.all([...this.entries.values()].filter((e) => e.isRunning).map((e) => this.stop(e.id)));
	}

	private installExitHook(): void {
		if (this.hasExitHook) return;
		this.hasExitHook = true;
		process.on('exit', () => {
			for (const e of this.entries.values()) {
				if (e.isRunning) killProcessTree(e.child, { sync: true });
			}
		});
		// The default action for these skips the exit hook and would leave servers running.
		for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
			process.once(signal, () => process.exit(signal === 'SIGTERM' ? 143 : 129));
		}
	}
}

export const backgroundProcesses = new BackgroundProcesses();
