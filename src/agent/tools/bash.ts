import { z } from 'zod';
import { spawn } from 'node:child_process';
import { resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_BYTES = 64 * 1024;

const bashInputSchema = z.object({
	command: z.string().min(1).describe('Shell command to execute.'),
	cwd: z
		.string()
		.optional()
		.describe('Working directory for the command (absolute or workspace-relative). Defaults to workspace cwd.'),
	timeoutMs: z
		.number()
		.int()
		.positive()
		.max(MAX_TIMEOUT_MS)
		.optional()
		.describe(`Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`),
});

type BashInput = z.infer<typeof bashInputSchema>;

function killProcessTree(pid: number | undefined, fallbackKill: () => void): void {
	if (pid !== undefined && process.platform === 'win32') {
		try {
			spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
			return;
		} catch {
			// Fall back to child.kill()
		}
	} else if (pid !== undefined && process.platform !== 'win32') {
		try {
			// Negative PID kills the entire POSIX process group spawned with detached: true
			process.kill(-pid, 'SIGTERM');
			return;
		} catch {
			// Fall back to child.kill()
		}
	}
	fallbackKill();
}

export const bashTool: AstraTool<BashInput> = {
	name: 'bash',
	description:
		'Execute a shell command in the workspace and capture stdout, stderr, and exit code. ' +
		'Use for running tests, builds, linters, and git commands. Prefer dedicated file tools over shell for reading/editing files.',
	inputSchema: bashInputSchema,
	readOnly: false,
	parallelSafe: false,
	requiresPermission: true,
	describeCall: ({ command, cwd }) => (cwd ? `[${cwd}] ${command}` : command),

	run: async (
		{ command, cwd: inputCwd, timeoutMs }: BashInput,
		ctx: ToolContext,
	): Promise<string> => {
		const workingDir = inputCwd ? resolveToolPath(inputCwd, ctx.cwd) : ctx.cwd;
		const effectiveTimeout = Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);

		return new Promise<string>((resolvePromise) => {
			if (ctx.signal?.aborted) {
				resolvePromise('Error: Command cancelled before starting.');
				return;
			}

			const child = spawn(command, {
				cwd: workingDir,
				shell: true,
				detached: process.platform !== 'win32',
				windowsHide: true,
				stdio: ['ignore', 'pipe', 'pipe'],
			});

			let stdout = '';
			let stderr = '';
			let stdoutTruncated = false;
			let stderrTruncated = false;
			let timedOut = false;
			let aborted = false;
			let settled = false;

			const appendChunk = (current: string, chunk: Buffer): { text: string; truncated: boolean } => {
				if (current.length >= MAX_CAPTURE_BYTES) {
					return { text: current, truncated: true };
				}
				const next = current + chunk.toString('utf-8');
				if (next.length > MAX_CAPTURE_BYTES) {
					return { text: next.slice(0, MAX_CAPTURE_BYTES), truncated: true };
				}
				return { text: next, truncated: false };
			};

			child.stdout.on('data', (chunk: Buffer) => {
				const res = appendChunk(stdout, chunk);
				stdout = res.text;
				if (res.truncated) stdoutTruncated = true;
			});

			child.stderr.on('data', (chunk: Buffer) => {
				const res = appendChunk(stderr, chunk);
				stderr = res.text;
				if (res.truncated) stderrTruncated = true;
			});

			const timer = setTimeout(() => {
				timedOut = true;
				killProcessTree(child.pid, () => child.kill('SIGTERM'));
			}, effectiveTimeout);

			const onAbort = () => {
				aborted = true;
				killProcessTree(child.pid, () => child.kill('SIGTERM'));
			};

			ctx.signal?.addEventListener('abort', onAbort, { once: true });

			const finish = (text: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				ctx.signal?.removeEventListener('abort', onAbort);
				resolvePromise(text);
			};

			child.on('error', (err) => {
				finish(`Error executing command: ${err.message}`);
			});

			child.on('close', (code) => {
				const sections: string[] = [];
				if (aborted) {
					sections.push('Status: cancelled by user');
				} else if (timedOut) {
					sections.push(`Status: timed out after ${effectiveTimeout}ms`);
				} else {
					sections.push(`Exit code: ${code ?? 'unknown'}`);
				}

				if (stdout.trim() !== '') {
					sections.push(
						`STDOUT:\n${stdout.trimEnd()}${stdoutTruncated ? '\n… [stdout truncated]' : ''}`,
					);
				}
				if (stderr.trim() !== '') {
					sections.push(
						`STDERR:\n${stderr.trimEnd()}${stderrTruncated ? '\n… [stderr truncated]' : ''}`,
					);
				}
				if (stdout.trim() === '' && stderr.trim() === '') {
					sections.push('(no output)');
				}

				finish(sections.join('\n\n'));
			});
		});
	},
};
