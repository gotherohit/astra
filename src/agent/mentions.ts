import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
	loadAttachmentFromPath,
	MAX_ATTACHMENTS_PER_TURN,
	toAttachmentSummary,
} from './attachments.js';
import { isPathInsideWorkspace, resolveToolPath } from './tools/pathUtils.js';
import type { Attachment, AttachmentSummary } from './types.js';

const MAX_WORKSPACE_FILES = 1_000;
const MAX_SCAN_DEPTH = 6;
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
	'venv',
	'appdata',
	'application data',
	'local settings',
	'nethood',
	'printhood',
	'recent',
	'sendto',
	'start menu',
	'templates',
	'cookies',
	'library',
	'$recycle.bin',
	'system volume information',
]);

/**
 * Lists workspace-relative file paths for `@file` autocomplete using breadth-first
 * traversal (so top-level files always appear first, even in home directories like
 * `C:\Users\<name>` or `~`), skipping hidden dot-folders and noisy OS/build directories.
 */
export function listWorkspaceFiles(cwd: string, maxFiles: number = MAX_WORKSPACE_FILES): string[] {
	const files: string[] = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];

	while (queue.length > 0 && files.length < maxFiles) {
		const current = queue.shift()!;
		let entries;
		try {
			entries = readdirSync(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}

		const subdirs: string[] = [];
		for (const entry of entries) {
			if (files.length >= maxFiles) break;
			const name = entry.name;
			const full = join(current.dir, name);
			if (entry.isDirectory()) {
				if (current.depth >= MAX_SCAN_DEPTH) continue;
				const lower = name.toLowerCase();
				if (name.startsWith('.') || IGNORED_DIRS.has(lower)) continue;
				subdirs.push(full);
			} else if (entry.isFile()) {
				const lower = name.toLowerCase();
				if (lower.startsWith('ntuser.dat') || lower === 'desktop.ini' || lower === 'thumbs.db' || lower === '.ds_store') {
					continue;
				}
				files.push(relative(cwd, full).replace(/\\/g, '/'));
			}
		}

		if (current.depth < MAX_SCAN_DEPTH) {
			subdirs.sort();
			for (const sub of subdirs) {
				queue.push({ dir: sub, depth: current.depth + 1 });
			}
		}
	}

	files.sort((a, b) => {
		const depthA = a.split('/').length;
		const depthB = b.split('/').length;
		if (depthA !== depthB) return depthA - depthB;
		const dotA = a.startsWith('.') ? 1 : 0;
		const dotB = b.startsWith('.') ? 1 : 0;
		if (dotA !== dotB) return dotA - dotB;
		return a.localeCompare(b);
	});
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
	/** Binary multimodal attachments (images, PDFs) discovered via @mentions. */
	attachments: Attachment[];
	/** Lightweight metadata for all attached @file mentions (text, notebooks, images, PDFs). */
	attachedSummaries: AttachmentSummary[];
}

/**
 * Resolves `@path/to/file` and `@"path with spaces/file.png"` tokens in a user prompt
 * into attached workspace text blocks or binary multimodal attachments (images, PDFs).
 * Strictly restricted to files inside `cwd` for security.
 */
export function expandFileMentions(prompt: string, cwd: string): ExpandedMentions {
	const regex = /(?:^|\s)@(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./\\-]+))/g;
	const seen = new Set<string>();
	const attachedFiles: string[] = [];
	const missingFiles: string[] = [];
	const blocks: string[] = [];
	const attachments: Attachment[] = [];
	const attachedSummaries: AttachmentSummary[] = [];

	let match: RegExpExecArray | null;
	while ((match = regex.exec(prompt)) !== null) {
		const quoted = match[1] ?? match[2];
		const rawRef = quoted !== undefined ? quoted.trim() : (match[3] ?? '').replace(/[.,;:!?)]+$/, '');
		if (rawRef === '' || seen.has(rawRef)) continue;
		seen.add(rawRef);

		const abs = resolveToolPath(rawRef, cwd);
		if (!isPathInsideWorkspace(abs, cwd)) {
			missingFiles.push(`${rawRef} (outside workspace)`);
			continue;
		}
		if (!existsSync(abs)) {
			// Only treat tokens containing a path separator, extension, or explicit quotes as file mentions
			if (quoted !== undefined || rawRef.includes('/') || rawRef.includes('\\') || rawRef.includes('.')) {
				missingFiles.push(rawRef);
			}
			continue;
		}

		try {
			const st = statSync(abs);
			if (!st.isFile()) continue;
			if (attachedFiles.length >= MAX_ATTACHMENTS_PER_TURN) {
				missingFiles.push(`${rawRef} (max ${MAX_ATTACHMENTS_PER_TURN} attachments per turn)`);
				continue;
			}
			const rel = relative(cwd, abs).replace(/\\/g, '/');
			const loaded = loadAttachmentFromPath(abs, rel);
			if (!loaded.ok) {
				missingFiles.push(`${rel} (${loaded.reason})`);
				continue;
			}
			attachedFiles.push(rel);
			attachedSummaries.push(toAttachmentSummary(loaded.attachment));
			if (loaded.attachment.kind === 'text') {
				blocks.push(`<file path="${rel}">\n${loaded.attachment.text ?? ''}\n</file>`);
			} else {
				attachments.push(loaded.attachment);
			}
		} catch {
			missingFiles.push(rawRef);
		}
	}

	if (blocks.length === 0) {
		return { prompt, attachedFiles, missingFiles, attachments, attachedSummaries };
	}

	return {
		prompt: `${prompt}\n\n[Attached workspace files from @mentions]\n${blocks.join('\n\n')}`,
		attachedFiles,
		missingFiles,
		attachments,
		attachedSummaries,
	};
}
