import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxMode } from '../config/config.js';
import { realPath } from './tools/pathUtils.js';

/**
 * OS-level confinement for shell commands: writes only inside the workspace (or
 * nowhere), no network, and no access to Astra's stored API keys.
 *
 * Linux and WSL use bubblewrap, macOS uses sandbox-exec. Windows has no equivalent
 * that can be applied from Node, so there Astra keeps asking before each command.
 */
export interface SandboxSupport {
	available: boolean;
	engine?: 'bubblewrap' | 'sandbox-exec';
	/** Why it is unavailable, and what the user can do about it. */
	reason?: string;
}

let cached: SandboxSupport | null = null;

export function getSandboxSupport(): SandboxSupport {
	cached ??= detect();
	return cached;
}

function detect(): SandboxSupport {
	if (process.platform === 'darwin') {
		return existsSync('/usr/bin/sandbox-exec')
			? { available: true, engine: 'sandbox-exec' }
			: { available: false, reason: 'sandbox-exec was not found on this Mac.' };
	}
	if (process.platform === 'linux') {
		// Run it for real: many containers ship bwrap but forbid the namespaces it needs.
		const probe = spawnSync(
			'bwrap',
			['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', '--proc', '/proc', 'true'],
			{ stdio: 'ignore', timeout: 5000 },
		);
		if (probe.status === 0) return { available: true, engine: 'bubblewrap' };
		return {
			available: false,
			reason: probe.error
				? 'bubblewrap is not installed (for example: sudo apt install bubblewrap).'
				: 'bubblewrap is installed but this system does not allow it to create namespaces.',
		};
	}
	return {
		available: false,
		reason: 'Command sandboxing is not available on native Windows. Run Astra inside WSL to use it.',
	};
}

/** Folders inside the workspace that stay read-only because their contents run later. */
const PROTECTED_DIRS = ['.git', '.astra'];

export function buildBubblewrapArgs(mode: SandboxMode, workspace: string, workingDir: string): string[] {
	const root = realPath(workspace);
	const keys = join(homedir(), '.astra');
	const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'];
	// Hides sockets (Docker, ssh-agent, D-Bus, WSL interop) that would lead out of the sandbox.
	args.push('--tmpfs', '/run');
	if (existsSync(keys)) args.push('--tmpfs', keys);
	args.push(mode === 'workspace-write' ? '--bind' : '--ro-bind', root, root);
	for (const dir of PROTECTED_DIRS) {
		const path = join(root, dir);
		if (existsSync(path)) args.push('--ro-bind', path, path);
	}
	args.push(
		'--unshare-net',
		'--unshare-pid',
		'--die-with-parent',
		'--new-session',
		'--chdir',
		realPath(workingDir),
	);
	return args;
}

export function buildSeatbeltProfile(mode: SandboxMode, workspace: string): string {
	const quote = (path: string) => `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
	const root = realPath(workspace);
	const writable = [realPath(tmpdir()), '/private/tmp', ...(mode === 'workspace-write' ? [root] : [])];
	return [
		'(version 1)',
		'(allow default)',
		'(deny network*)',
		'(deny file-write*)',
		`(allow file-write* ${writable.map((p) => `(subpath ${quote(p)})`).join(' ')} (regex #"^/dev/"))`,
		`(deny file-write* ${PROTECTED_DIRS.map((d) => `(subpath ${quote(join(root, d))})`).join(' ')})`,
		`(deny file-read* (subpath ${quote(join(realPath(homedir()), '.astra'))}))`,
	].join('\n');
}

/** Wraps a shell invocation, or returns null when the sandbox is off or unavailable. */
export function wrapWithSandbox(
	mode: SandboxMode,
	file: string,
	args: string[],
	workspace: string,
	workingDir: string,
): { file: string; args: string[] } | null {
	if (mode === 'off') return null;
	const support = getSandboxSupport();
	if (support.engine === 'bubblewrap') {
		return {
			file: 'bwrap',
			args: [...buildBubblewrapArgs(mode, workspace, workingDir), '--', file, ...args],
		};
	}
	if (support.engine === 'sandbox-exec') {
		return {
			file: '/usr/bin/sandbox-exec',
			args: ['-p', buildSeatbeltProfile(mode, workspace), file, ...args],
		};
	}
	return null;
}
