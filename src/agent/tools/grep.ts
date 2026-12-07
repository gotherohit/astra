import { z } from 'zod';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { globToRegExp } from './glob.js';
import { resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const MAX_MATCHES = 100;
const MAX_LINE_CHARS = 300;
const MAX_FILE_BYTES = 2 * 1024 * 1024; // skip >2MB files
const DEFAULT_IGNORED_DIRS = new Set([
	'node_modules',
	'.git',
	'dist',
	'build',
	'.next',
	'.turbo',
	'coverage',
	'__pycache__',
	'.venv',
]);

function looksBinary(buf: Buffer): boolean {
	const checkLen = Math.min(buf.length, 4096);
	for (let i = 0; i < checkLen; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

const grepInputSchema = z.object({
	pattern: z.string().min(1).describe('Regular expression (or literal text) to search for.'),
	path: z
		.string()
		.optional()
		.describe('File or directory to search in (absolute or workspace-relative). Defaults to cwd.'),
	glob: z
		.string()
		.optional()
		.describe('Optional file glob filter (e.g. "*.ts", "src/**/*.tsx").'),
	caseInsensitive: z
		.boolean()
		.optional()
		.describe('Case-insensitive matching when true. Defaults to false.'),
});

type GrepInput = z.infer<typeof grepInputSchema>;

export const grepTool: AstraTool<GrepInput> = {
	name: 'grep',
	description:
		'Search file contents using a regular expression. Returns `path:line: content` matches. ' +
		'Skips binary files and node_modules/.git/dist by default.',
	inputSchema: grepInputSchema,
	readOnly: true,
	parallelSafe: true,
	requiresPermission: false,
	describeCall: ({ pattern, path, glob }) => {
		const parts = [`/${pattern}/`];
		if (path) parts.push(`in ${path}`);
		if (glob) parts.push(`(${glob})`);
		return parts.join(' ');
	},

	run: async (
		{ pattern, path: targetPath, glob: fileGlob, caseInsensitive }: GrepInput,
		ctx: ToolContext,
	): Promise<string> => {
		let regex: RegExp;
		try {
			regex = new RegExp(pattern, caseInsensitive ? 'i' : '');
		} catch (err) {
			return `Error: Invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`;
		}

		const resolvedTarget = targetPath ? resolveToolPath(targetPath, ctx.cwd) : ctx.cwd;
		const globMatcher = fileGlob ? globToRegExp(fileGlob) : null;
		const matches: string[] = [];
		let truncated = false;

		let targetStat;
		try {
			targetStat = await stat(resolvedTarget);
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e.code === 'ENOENT') return `Error: Path not found: ${resolvedTarget}`;
			return `Error accessing path: ${e.message}`;
		}

		async function searchFile(filePath: string, displayRoot: string): Promise<void> {
			if (ctx.signal?.aborted || truncated) return;
			try {
				const st = await stat(filePath);
				if (st.size > MAX_FILE_BYTES) return;
				const buf = await readFile(filePath, { signal: ctx.signal });
				if (looksBinary(buf)) return;
				const text = buf.toString('utf-8');
				const lines = text.split('\n');
				const rel = relative(displayRoot, filePath).replace(/\\/g, '/') || filePath;

				for (let i = 0; i < lines.length; i++) {
					const rawLine = lines[i]!;
					const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
					if (regex.test(line)) {
						const clipped =
							line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + '…' : line;
						matches.push(`${rel}:${i + 1}: ${clipped}`);
						if (matches.length >= MAX_MATCHES) {
							truncated = true;
							return;
						}
					}
				}
			} catch {
				// Ignore unreadable files during recursive search
			}
		}

		async function walk(dir: string, displayRoot: string): Promise<void> {
			if (ctx.signal?.aborted || truncated) return;
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (ctx.signal?.aborted || truncated) return;
				const full = join(dir, entry.name);
				if (entry.isDirectory()) {
					if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
					await walk(full, displayRoot);
				} else if (entry.isFile()) {
					const rel = relative(displayRoot, full).replace(/\\/g, '/');
					if (globMatcher !== null && !globMatcher.test(rel) && !globMatcher.test(entry.name)) {
						continue;
					}
					await searchFile(full, displayRoot);
				}
			}
		}

		if (targetStat.isFile()) {
			await searchFile(resolvedTarget, ctx.cwd);
		} else if (targetStat.isDirectory()) {
			await walk(resolvedTarget, resolvedTarget);
		} else {
			return `Error: Unsupported path type: ${resolvedTarget}`;
		}

		if (ctx.signal?.aborted) {
			return 'Error: Grep search cancelled.';
		}

		if (matches.length === 0) {
			return `No matches found for /${pattern}/ in ${resolvedTarget}.`;
		}

		const footer = truncated
			? `\n\n… truncated at ${MAX_MATCHES} matches. Narrow your pattern, path, or glob filter.`
			: '';
		return matches.join('\n') + footer;
	},
};
