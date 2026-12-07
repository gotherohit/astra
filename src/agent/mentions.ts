import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isPathInsideWorkspace, resolveToolPath } from './tools/pathUtils.js';

const MAX_MENTION_FILE_CHARS = 12_000;
const MAX_WORKSPACE_FILES = 300;
const IGNORED_DIRS = new Set([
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
 * Lists workspace-relative file paths for `@file` autocomplete (fast, capped).
 */
export function listWorkspaceFiles(cwd: string, maxFiles: number = MAX_WORKSPACE_FILES): string[] {
	const files: string[] = [];

	function walk(dir: string): void {
		if (files.length >= maxFiles) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (files.length >= maxFiles) return;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (IGNORED_DIRS.has(entry.name)) continue;
				walk(full);
			} else if (entry.isFile()) {
				files.push(relative(cwd, full).replace(/\\/g, '/'));
			}
		}
	}

	walk(cwd);
	files.sort();
	return files;
}

/**
 * Extracts the trailing `@query` token at the end of a prompt, if present.
 * Ignores email-like strings (`foo@bar.com`) by requiring start-of-string or whitespace before `@`.
 */
export function extractActiveAtQuery(input: string): { query: string; startIndex: number } | null {
	const match = /(?:^|\s)@([^\s@]*)$/.exec(input);
	if (!match) return null;
	const full = match[0];
	const query = match[1] ?? '';
	const atPos = input.length - query.length - 1;
	if (full.length === 0 || atPos < 0) return null;
	return { query, startIndex: atPos };
}

export function filterFileMentions(query: string, files: readonly string[]): string[] {
	const q = query.trim().toLowerCase();
	if (q === '') return files.slice(0, 30);

	const prefix: string[] = [];
	const basenameMatch: string[] = [];
	const substring: string[] = [];

	for (const f of files) {
		const lower = f.toLowerCase();
		const base = lower.split('/').pop() ?? lower;
		if (lower.startsWith(q)) {
			prefix.push(f);
		} else if (base.startsWith(q)) {
			basenameMatch.push(f);
		} else if (lower.includes(q)) {
			substring.push(f);
		}
	}

	return [...prefix, ...basenameMatch, ...substring].slice(0, 30);
}

export interface ExpandedMentions {
	prompt: string;
	attachedFiles: string[];
	missingFiles: string[];
}

/**
 * Resolves `@path/to/file` tokens in a user prompt into attached workspace file blocks.
 * Strictly restricted to files inside `cwd` for security.
 */
export function expandFileMentions(prompt: string, cwd: string): ExpandedMentions {
	const regex = /(?:^|\s)@([A-Za-z0-9_./\\-]+)/g;
	const seen = new Set<string>();
	const attachedFiles: string[] = [];
	const missingFiles: string[] = [];
	const blocks: string[] = [];

	let match: RegExpExecArray | null;
	while ((match = regex.exec(prompt)) !== null) {
		const rawRef = (match[1] ?? '').replace(/[.,;:!?)]+$/, '');
		if (rawRef === '' || seen.has(rawRef)) continue;
		seen.add(rawRef);

		const abs = resolveToolPath(rawRef, cwd);
		if (!isPathInsideWorkspace(abs, cwd)) {
			missingFiles.push(`${rawRef} (outside workspace)`);
			continue;
		}
		if (!existsSync(abs)) {
			// Only treat tokens containing a path separator or file extension as file mentions
			if (rawRef.includes('/') || rawRef.includes('\\') || rawRef.includes('.')) {
				missingFiles.push(rawRef);
			}
			continue;
		}

		try {
			const st = statSync(abs);
			if (!st.isFile()) continue;
			const raw = readFileSync(abs, 'utf-8');
			const clipped =
				raw.length > MAX_MENTION_FILE_CHARS
					? `${raw.slice(0, MAX_MENTION_FILE_CHARS)}\n… [truncated from ${raw.length} chars]`
					: raw;
			const rel = relative(cwd, abs).replace(/\\/g, '/');
			attachedFiles.push(rel);
			blocks.push(`<file path="${rel}">\n${clipped}\n</file>`);
		} catch {
			missingFiles.push(rawRef);
		}
	}

	if (blocks.length === 0) {
		return { prompt, attachedFiles, missingFiles };
	}

	return {
		prompt: `${prompt}\n\n[Attached workspace files from @mentions]\n${blocks.join('\n\n')}`,
		attachedFiles,
		missingFiles,
	};
}
