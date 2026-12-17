import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const DEFAULT_MEMORY_ROOT = join(homedir(), '.astra', 'memory');
const MAX_MEMORY_ENTRIES = 50;
const MAX_ENTRY_CHARS = 500;
const MAX_PROMPT_MEMORY_CHARS = 3_000;

const MemoryEntrySchema = z.object({
	id: z.string(),
	key: z.string().min(1),
	content: z.string().min(1),
	createdAt: z.string(),
	updatedAt: z.string(),
});

const MemoryFileSchema = z.object({
	version: z.literal(1),
	cwd: z.string(),
	entries: z.array(MemoryEntrySchema),
});

export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

function getMemoryFilePath(cwd: string, root: string = DEFAULT_MEMORY_ROOT): string {
	const normalized = resolve(cwd);
	const hash = createHash('sha256')
		.update(process.platform === 'win32' ? normalized.toLowerCase() : normalized)
		.digest('hex')
		.slice(0, 16);
	return join(root, `${hash}.json`);
}

function normalizeKey(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-_ ]+/g, '')
		.replace(/\s+/g, '-')
		.slice(0, 64);
}

export function loadProjectMemory(
	cwd: string,
	root: string = DEFAULT_MEMORY_ROOT,
): MemoryEntry[] {
	const file = getMemoryFilePath(cwd, root);
	if (!existsSync(file)) return [];
	try {
		const raw = JSON.parse(readFileSync(file, 'utf-8'));
		const parsed = MemoryFileSchema.safeParse(raw);
		return parsed.success ? parsed.data.entries : [];
	} catch {
		return [];
	}
}

function writeMemoryEntries(
	cwd: string,
	entries: MemoryEntry[],
	root: string = DEFAULT_MEMORY_ROOT,
): void {
	mkdirSync(root, { recursive: true });
	const file = getMemoryFilePath(cwd, root);
	const tmp = `${file}.tmp`;
	const record = {
		version: 1 as const,
		cwd: resolve(cwd),
		entries: entries.slice(-MAX_MEMORY_ENTRIES),
	};
	writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf-8');
	renameSync(tmp, file);
}

export function upsertProjectMemory(
	cwd: string,
	rawKey: string,
	rawContent: string,
	root: string = DEFAULT_MEMORY_ROOT,
): MemoryEntry {
	const key = normalizeKey(rawKey);
	const content = rawContent.trim().slice(0, MAX_ENTRY_CHARS);
	if (!key) throw new Error('Memory key cannot be empty.');
	if (!content) throw new Error('Memory content cannot be empty.');

	const entries = loadProjectMemory(cwd, root);
	const now = new Date().toISOString();
	const idx = entries.findIndex((e) => e.key === key);
	if (idx !== -1) {
		const updated: MemoryEntry = {
			...entries[idx]!,
			content,
			updatedAt: now,
		};
		entries[idx] = updated;
		writeMemoryEntries(cwd, entries, root);
		return updated;
	}

	const created: MemoryEntry = {
		id: randomUUID(),
		key,
		content,
		createdAt: now,
		updatedAt: now,
	};
	entries.push(created);
	writeMemoryEntries(cwd, entries, root);
	return created;
}

export function deleteProjectMemory(
	cwd: string,
	idOrKey: string,
	root: string = DEFAULT_MEMORY_ROOT,
): boolean {
	const entries = loadProjectMemory(cwd, root);
	const norm = normalizeKey(idOrKey);
	const next = entries.filter((e) => e.id !== idOrKey && e.key !== norm);
	if (next.length === entries.length) return false;
	writeMemoryEntries(cwd, next, root);
	return true;
}

export function clearProjectMemory(cwd: string, root: string = DEFAULT_MEMORY_ROOT): number {
	const entries = loadProjectMemory(cwd, root);
	if (entries.length === 0) return 0;
	writeMemoryEntries(cwd, [], root);
	return entries.length;
}

export function formatMemoryForPrompt(entries: MemoryEntry[]): string {
	if (entries.length === 0) return '';
	const lines: string[] = [];
	let total = 0;
	for (const e of entries) {
		const line = `- **${e.key}**: ${e.content}`;
		if (total + line.length > MAX_PROMPT_MEMORY_CHARS) break;
		lines.push(line);
		total += line.length;
	}
	return lines.join('\n');
}
