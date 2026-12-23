import { z } from 'zod';
import { backgroundProcesses } from '../processes.js';
import { getSandboxSupport } from '../sandbox.js';
import { killProcessTree, OutputBuffer, spawnShellCommand } from '../shell.js';
import { resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** Below the agent's own limit, so this tail-heavy cut is the one the model sees. */
const MAX_STDOUT_CHARS = 10_000;
const MAX_STDERR_CHARS = 5_000;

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
	background: z
		.boolean()
		.optional()
		.describe('Start the command and return immediately with an ID. Use for dev servers, watchers and very long jobs, then use `process` to read output or stop it.'),
	unsandboxed: z
		.boolean()
		.optional()
		.describe('Only when the sandbox blocked something the task needs (network access, writing outside the workspace, git commits): ask the user to run it without the sandbox.'),
});

type BashInput = z.infer<typeof bashInputSchema>;

/** Whether this call will really be confined; drives the permission check. */
export function isSandboxedCall(input: unknown, sandbox: ToolContext['sandbox']): boolean {
	if (!sandbox || sandbox === 'off' || !getSandboxSupport().available) return false;
	return !(typeof input === 'object' && input !== null && (input as BashInput).unsandboxed === true);
}

function clip(output: string, maxChars: number): string {
	const text = output.trimEnd();
	if (text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.3);
	const tail = maxChars - head;
	return `${text.slice(0, head)}\n… [${text.length - maxChars} characters omitted] …\n${text.slice(-tail)}`;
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
	describeCall: ({ command, cwd, background, unsandboxed }) =>
		`${cwd ? `[${cwd}] ` : ''}${command}${background ? ' (background)' : ''}${unsandboxed ? ' (without sandbox)' : ''}`,

	run: async (input: BashInput, ctx: ToolContext): Promise<string> => {
		const { command, timeoutMs } = input;
		const spawnOptions = {
			cwd: input.cwd ? resolveToolPath(input.cwd, ctx.cwd) : ctx.cwd,
			workspace: ctx.cwd,
			sandbox: isSandboxedCall(input, ctx.sandbox) ? ctx.sandbox : ('off' as const),
		};
		if (ctx.signal?.aborted) return 'Error: Command cancelled before starting.';

		if (input.background) {
			const id = backgroundProcesses.start(command, spawnOptions);
			// Give it a moment so an immediate failure (typo, port in use) is reported right here.
			const first = await backgroundProcesses.read(id, 1500, ctx.signal);
			return (
				`Started in background as ${id} (${first?.status}). ` +
				`Use process({"action":"output","id":"${id}"}) to read more output.` +
				(first?.output.trim() ? `\n\nOutput so far:\n${clip(first.output, MAX_STDOUT_CHARS)}` : '')
			);
		}

		const effectiveTimeout = Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
		return new Promise<string>((resolvePromise) => {
			const { child, sandboxed } = spawnShellCommand(command, spawnOptions);
			const stdout = new OutputBuffer();
			const stderr = new OutputBuffer();
			let stopReason: 'timeout' | 'aborted' | null = null;
			let settled = false;

			child.stdout?.setEncoding('utf8');
			child.stderr?.setEncoding('utf8');
			child.stdout?.on('data', (chunk: string) => stdout.append(chunk));
			child.stderr?.on('data', (chunk: string) => stderr.append(chunk));

			const finish = (text: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				ctx.signal?.removeEventListener('abort', onAbort);
				resolvePromise(text);
			};
			const report = (code: number | null) => {
				const sections: string[] = [];
				if (stopReason === 'aborted') {
					sections.push('Status: cancelled by user');
				} else if (stopReason === 'timeout') {
					sections.push(
						`Status: timed out after ${effectiveTimeout}ms. For servers and watchers use background: true.`,
					);
				} else {
					sections.push(`Exit code: ${code ?? 'unknown'}`);
				}
				const out = clip(stdout.toString(), MAX_STDOUT_CHARS);
				const err = clip(stderr.toString(), MAX_STDERR_CHARS);
				if (out.trim() !== '') sections.push(`STDOUT:\n${out}`);
				if (err.trim() !== '') sections.push(`STDERR:\n${err}`);
				if (out.trim() === '' && err.trim() === '') sections.push('(no output)');
				if (sandboxed && code !== 0 && stopReason === null) {
					sections.push(
						'(Ran in the sandbox: no network, writes only inside the workspace, .git and .astra read-only. ' +
							'If that caused the failure, retry with unsandboxed: true to ask the user.)',
					);
				}
				finish(sections.join('\n\n'));
			};

			const stop = (reason: 'timeout' | 'aborted') => {
				stopReason = reason;
				killProcessTree(child);
				// A grandchild can hold the pipes open; do not wait for it forever.
				setTimeout(() => report(null), 5000).unref();
			};
			const onAbort = () => stop('aborted');
			const timer = setTimeout(() => stop('timeout'), effectiveTimeout);
			ctx.signal?.addEventListener('abort', onAbort, { once: true });

			child.on('error', (err) => finish(`Error: could not run command: ${err.message}`));
			child.on('close', (code) => report(code));
		});
	},
};
