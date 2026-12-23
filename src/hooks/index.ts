import { exec } from 'node:child_process';
import { isProjectTrusted } from '../config/trust.js';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const execAsync = promisify(exec);

const HookRuleSchema = z.object({
	match: z.string().default('*'),
	command: z.string().min(1),
	timeoutMs: z.number().int().positive().max(60_000).optional(),
});

const HooksConfigSchema = z.object({
	postEdit: z.array(HookRuleSchema).optional(),
	postWrite: z.array(HookRuleSchema).optional(),
});

export type HookRule = z.infer<typeof HookRuleSchema>;
export type HooksConfig = z.infer<typeof HooksConfigSchema>;
export type HookEvent = 'postEdit' | 'postWrite';

export interface HookRunResult {
	command: string;
	ok: boolean;
	output: string;
}

const GLOBAL_HOOKS_FILE = join(homedir(), '.astra', 'hooks.json');
const DEFAULT_HOOK_TIMEOUT_MS = 15_000;
const MAX_HOOK_OUTPUT_CHARS = 1_500;

export function matchHookPattern(pattern: string, filePath: string): boolean {
	const p = pattern.trim();
	if (p === '' || p === '*' || p === '**/*') return true;
	const normalizedPath = filePath.replace(/\\/g, '/');
	const fileName = basename(normalizedPath);

	// Convert simple glob (`*.ts`, `src/*.tsx`, `*.test.ts`) into regex
	const escaped = p
		.replace(/\\/g, '/')
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*/g, '.*')
		.replace(/\?/g, '.');
	const re = new RegExp(`^${escaped}$`, 'i');
	return re.test(fileName) || re.test(normalizedPath);
}

export function loadHooksConfig(
	cwd: string,
	globalFile: string = GLOBAL_HOOKS_FILE,
	isTrusted: (cwd: string) => boolean = isProjectTrusted,
): HooksConfig {
	const localFile = join(cwd, '.astra', 'hooks.json');
	// Hooks run shell commands, so a repository's own hooks need the user's trust first.
	const target = existsSync(localFile) && isTrusted(cwd) ? localFile : existsSync(globalFile) ? globalFile : null;
	if (!target) return {};
	try {
		const raw = JSON.parse(readFileSync(target, 'utf-8'));
		const parsed = HooksConfigSchema.safeParse(raw);
		return parsed.success ? parsed.data : {};
	} catch {
		return {};
	}
}

/**
 * Replaces `{file}` with a quoted path. The name comes from the model or the repo, so
 * a file called `a.ts; rm -rf ~` must reach the command as one plain argument.
 */
export function interpolateFile(command: string, filePath: string): string | null {
	if (!command.includes('{file}')) return command;
	const isWindows = process.platform === 'win32';
	// cmd.exe expands %VAR% even inside quotes and has no reliable escape for it.
	if (isWindows && /["%!\r\n]/.test(filePath)) return null;
	const quoted = isWindows ? `"${filePath}"` : `'${filePath.replace(/'/g, `'\\''`)}'`;
	// Accept templates that already quote the placeholder.
	return command.replace(/"\{file\}"|'\{file\}'|\{file\}/g, () => quoted);
}

export async function runPostFileHooks(
	event: HookEvent,
	filePath: string,
	cwd: string,
	options?: {
		globalFile?: string;
		signal?: AbortSignal;
		isTrusted?: (cwd: string) => boolean;
	},
): Promise<HookRunResult[]> {
	const config = loadHooksConfig(cwd, options?.globalFile, options?.isTrusted);
	const rules = config[event] ?? [];
	const matching = rules.filter((r) => matchHookPattern(r.match, filePath));
	if (matching.length === 0) return [];

	const results: HookRunResult[] = [];
	for (const rule of matching) {
		if (options?.signal?.aborted) break;
		const cmd = interpolateFile(rule.command, filePath);
		if (cmd === null) {
			results.push({
				command: rule.command,
				ok: false,
				output: 'Skipped: this file name contains characters that are unsafe in a Windows command.',
			});
			continue;
		}
		try {
			const { stdout, stderr } = await execAsync(cmd, {
				cwd,
				timeout: rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
				maxBuffer: 2 * 1024 * 1024,
				env: { ...process.env, ASTRA_FILE: filePath },
				signal: options?.signal,
			});
			const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
			results.push({
				command: cmd,
				ok: true,
				output: combined.slice(0, MAX_HOOK_OUTPUT_CHARS) || '(ok)',
			});
		} catch (err) {
			const e = err as { stdout?: string; stderr?: string; message?: string };
			const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
			results.push({
				command: cmd,
				ok: false,
				output: combined.slice(0, MAX_HOOK_OUTPUT_CHARS) || 'Hook failed',
			});
		}
	}
	return results;
}

export function formatHookResults(results: HookRunResult[]): string {
	if (results.length === 0) return '';
	const lines = ['', 'Post-edit hook results:'];
	for (const r of results) {
		lines.push(`- [${r.ok ? 'PASS' : 'FAIL'}] \`${r.command}\`: ${r.output}`);
	}
	return lines.join('\n');
}
