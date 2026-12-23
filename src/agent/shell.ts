import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { loadConfig, type SandboxMode } from '../config/config.js';
import { wrapWithSandbox } from './sandbox.js';

export interface ShellInfo {
	path: string;
	kind: 'posix' | 'powershell' | 'cmd';
	/** Shown to the model so it writes commands in the right syntax. */
	label: string;
}

let cached: ShellInfo | null = null;

/** Models write bash far more reliably than cmd.exe, so prefer Git Bash on Windows when present. */
function findGitBash(): string | null {
	const candidates: string[] = [];
	for (const dir of (process.env.PATH ?? '').split(delimiter)) {
		// <Git>\cmd\git.exe or <Git>\mingw64\bin\git.exe
		if (dir !== '' && existsSync(join(dir, 'git.exe'))) {
			candidates.push(join(dirname(dir), 'bin', 'bash.exe'));
			candidates.push(join(dirname(dirname(dir)), 'bin', 'bash.exe'));
		}
	}
	for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
		if (root) candidates.push(join(root, 'Git', 'bin', 'bash.exe'));
	}
	if (process.env.LOCALAPPDATA) {
		candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'));
	}
	// System32\bash.exe is WSL, which sees a different filesystem; it is never a candidate here.
	return candidates.find((c) => existsSync(c)) ?? null;
}

function describe(path: string): ShellInfo {
	const name = basename(path).toLowerCase().replace(/\.exe$/, '');
	if (name === 'powershell' || name === 'pwsh') return { path, kind: 'powershell', label: 'PowerShell' };
	if (name === 'cmd') return { path, kind: 'cmd', label: 'cmd.exe (Windows batch syntax, not bash)' };
	const isWindows = process.platform === 'win32';
	return { path, kind: 'posix', label: isWindows ? 'bash (Git Bash on Windows)' : name };
}

export function getShell(): ShellInfo {
	if (cached) return cached;
	const configured = process.env.ASTRA_SHELL || loadConfig().shell;
	if (configured && existsSync(configured)) {
		cached = describe(configured);
	} else if (process.platform === 'win32') {
		cached = describe(findGitBash() ?? process.env.ComSpec ?? 'cmd.exe');
	} else {
		cached = describe(existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh');
	}
	return cached;
}

export interface SpawnedCommand {
	child: ChildProcess;
	sandboxed: boolean;
}

export function spawnShellCommand(
	command: string,
	options: { cwd: string; workspace: string; sandbox?: SandboxMode },
): SpawnedCommand {
	const shell = getShell();
	const isWindows = process.platform === 'win32';
	const base = {
		cwd: options.cwd,
		detached: !isWindows,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
	};
	if (shell.kind === 'cmd') {
		return { child: spawn(command, { ...base, shell: shell.path }), sandboxed: false };
	}
	if (shell.kind === 'powershell') {
		const args = ['-NoProfile', '-NonInteractive', '-Command', command];
		return { child: spawn(shell.path, args, base), sandboxed: false };
	}
	if (isWindows) {
		// Windows argument quoting would mangle quotes and globs, so hand the command over in a variable.
		const env = { ...process.env, ASTRA_COMMAND: command };
		return {
			child: spawn(shell.path, ['-c', 'eval "$ASTRA_COMMAND"'], { ...base, env }),
			sandboxed: false,
		};
	}
	const args = ['-c', command];
	const wrapped = wrapWithSandbox(
		options.sandbox ?? 'off',
		shell.path,
		args,
		options.workspace,
		options.cwd,
	);
	return wrapped
		? { child: spawn(wrapped.file, wrapped.args, base), sandboxed: true }
		: { child: spawn(shell.path, args, base), sandboxed: false };
}

/** Stops a command and everything it started. `sync` is for use while Astra is exiting. */
export function killProcessTree(child: ChildProcess, options: { sync?: boolean } = {}): void {
	const { pid } = child;
	if (pid === undefined) return;
	if (process.platform === 'win32') {
		const args = ['/pid', String(pid), '/T', '/F'];
		if (options.sync) {
			spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
		} else {
			spawn('taskkill', args, { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
		}
		return;
	}
	const signalGroup = (signal: NodeJS.Signals) => {
		try {
			process.kill(-pid, signal); // negative PID: the whole group started with detached: true
		} catch {
			// Already gone
		}
	};
	signalGroup(options.sync ? 'SIGKILL' : 'SIGTERM');
	if (!options.sync) {
		setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) signalGroup('SIGKILL');
		}, 3000).unref();
	}
}

/** Keeps the start and the most recent end of a long output; errors are usually at the end. */
export class OutputBuffer {
	private head = '';
	private tail = '';
	private total = 0;
	private readCursor = 0;

	constructor(
		private readonly headChars = 16_000,
		private readonly tailChars = 64_000,
	) {}

	append(chunk: string): void {
		this.total += chunk.length;
		let rest = chunk;
		if (this.head.length < this.headChars) {
			const room = this.headChars - this.head.length;
			this.head += rest.slice(0, room);
			rest = rest.slice(room);
		}
		this.tail = (this.tail + rest).slice(-this.tailChars);
	}

	toString(): string {
		const omitted = this.total - this.head.length - this.tail.length;
		return omitted > 0
			? `${this.head}\n… [${omitted} characters omitted] …\n${this.tail}`
			: this.head + this.tail;
	}

	/** Output that arrived since the previous call. */
	readNew(): string {
		const fresh = this.total - this.readCursor;
		this.readCursor = this.total;
		if (fresh === 0) return '';
		const kept = this.head + this.tail;
		return fresh > kept.length ? this.toString() : kept.slice(-fresh);
	}
}
