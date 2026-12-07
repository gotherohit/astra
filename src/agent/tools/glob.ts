import { z } from 'zod';
import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { resolveToolPath } from './pathUtils.js';
import type { AstraTool, ToolContext } from './index.js';

const MAX_RESULTS = 200;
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

/**
 * Converts a glob pattern (supporting `**`, `*`, `?`) into a RegExp matching
 * forward-slash normalized relative paths.
 */
export function globToRegExp(pattern: string): RegExp {
	const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
	let regex = '^';
	let i = 0;

	while (i < normalized.length) {
		const ch = normalized[i]!;
		if (ch === '*') {
			if (normalized[i + 1] === '*') {
				if (normalized[i + 2] === '/') {
					// **/ matches zero or more directories
					regex += '(?:.*/)?';
					i += 3;
					continue;
				}
				regex += '.*';
				i += 2;
				continue;
			}
			regex += '[^/]*';
			i += 1;
		} else if (ch === '?') {
			regex += '[^/]';
			i += 1;
		} else if ('\\^$.|+()[]{}'.includes(ch)) {
			regex += `\\${ch}`;
			i += 1;
		} else {
			regex += ch;
			i += 1;
		}
	}

	regex += '$';
	return new RegExp(regex, process.platform === 'win32' ? 'i' : '');
}

const globInputSchema = z.object({
	pattern: z
		.string()
		.min(1)
		.describe('Glob pattern to match files (e.g. "src/**/*.ts", "*.json", "**/*test*").'),
	path: z
		.string()
		.optional()
		.describe('Base directory to search in (absolute or workspace-relative). Defaults to cwd.'),
	includeIgnored: z
		.boolean()
		.optional()
		.describe('When true, also searches node_modules, dist, .git, etc. Defaults to false.'),
});

type GlobInput = z.infer<typeof globInputSchema>;

export const globTool: AstraTool<GlobInput> = {
	name: 'glob',
	description:
		'Find files matching a glob pattern (e.g. "**/*.ts", "src/**/*.tsx"). ' +
		'Skips node_modules, .git, and dist by default. Returns paths relative to the search directory.',
	inputSchema: globInputSchema,
	readOnly: true,
	parallelSafe: true,
	requiresPermission: false,
	describeCall: ({ pattern, path }) => (path ? `${pattern} in ${path}` : pattern),

	run: async (
		{ pattern, path: basePath, includeIgnored }: GlobInput,
		ctx: ToolContext,
	): Promise<string> => {
		const rootDir = basePath ? resolveToolPath(basePath, ctx.cwd) : ctx.cwd;
		const matcher = globToRegExp(pattern);
		const matches: string[] = [];
		let truncated = false;

		async function walk(dir: string): Promise<void> {
			if (ctx.signal?.aborted || truncated) return;
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}

			for (const entry of entries) {
				if (ctx.signal?.aborted) return;
				if (matches.length >= MAX_RESULTS) {
					truncated = true;
					return;
				}
				const fullPath = join(dir, entry.name);
				if (entry.isDirectory()) {
					if (!includeIgnored && DEFAULT_IGNORED_DIRS.has(entry.name)) {
						continue;
					}
					await walk(fullPath);
				} else if (entry.isFile()) {
					const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
					if (matcher.test(rel)) {
						matches.push(rel);
					}
				}
			}
		}

		await walk(rootDir);

		if (ctx.signal?.aborted) {
			return 'Error: Glob search cancelled.';
		}

		if (matches.length === 0) {
			return `No files matched pattern "${pattern}" in ${rootDir}.`;
		}

		matches.sort();
		const footer = truncated
			? `\n\n… truncated at ${MAX_RESULTS} matches. Narrow your glob pattern or path.`
			: '';
		return matches.join('\n') + footer;
	},
};
