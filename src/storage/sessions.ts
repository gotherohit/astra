import { z } from 'zod';
import { modelMessageSchema, type ModelMessage } from 'ai';
import { stripBinaries } from '../agent/context.js';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isWorthSaving } from '../agent/notices.js';
import type { ConversationTurn, Segment, SessionUsage } from '../agent/types.js';

const DEFAULT_SESSIONS_ROOT = join(homedir(), '.astra', 'sessions');
const MAX_TITLE_CHARS = 64;

const SegmentSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('text'), text: z.string() }),
	z.object({
		type: z.literal('tool-call'),
		toolName: z.string(),
		// JSON drops the key when a model sent no input at all; the session must still load.
		input: z.unknown().optional(),
		summary: z.string().optional(),
	}),
	z.object({
		type: z.literal('tool-result'),
		toolName: z.string(),
		output: z.string(),
		isError: z.boolean().optional(),
	}),
	z.object({ type: z.literal('notice'), message: z.string() }),
]);

const UsageSchema = z.object({
	inputTokens: z.number().optional(),
	outputTokens: z.number().optional(),
	totalTokens: z.number().optional(),
});

const SerializedTurnSchema = z.object({
	id: z.string(),
	userPrompt: z.string(),
	agentResponse: z.string(),
	segments: z.array(SegmentSchema).optional(),
	usage: UsageSchema.optional(),
	durationMs: z.number().optional(),
	timestamp: z.string(),
	isSystemNotice: z.boolean().optional(),
	modelMessages: z.array(z.unknown()).optional(),
	modelRef: z.string().optional(),
	costUsd: z.number().optional(),
});

const SessionUsageSchema = z.object({
	inputTokens: z.number(),
	outputTokens: z.number(),
	totalTokens: z.number(),
	turns: z.number(),
	cachedInputTokens: z.number().optional(),
	costUsd: z.number().optional(),
});

const SessionRecordSchema = z.object({
	version: z.literal(1),
	id: z.string(),
	cwd: z.string(),
	title: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	compactedSummary: z.string().optional(),
	usage: SessionUsageSchema,
	turns: z.array(SerializedTurnSchema),
});

export interface SessionData {
	id: string;
	cwd: string;
	title: string;
	createdAt: Date;
	updatedAt: Date;
	compactedSummary?: string;
	usage: SessionUsage;
	turns: ConversationTurn[];
}

export interface SessionSummary {
	id: string;
	title: string;
	cwd: string;
	createdAt: Date;
	updatedAt: Date;
	turnCount: number;
	totalTokens: number;
	hasSummary: boolean;
}

/**
 * Deterministic, filesystem-safe key scoping saved sessions to a specific workspace folder.
 */
export function getProjectKey(cwd: string): string {
	const resolved = resolve(cwd);
	const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
	const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
	const slug = basename(resolved)
		.replace(/[^a-zA-Z0-9_-]/g, '_')
		.slice(0, 24) || 'root';
	return `${slug}-${hash}`;
}

export function getProjectSessionsDir(
	cwd: string,
	sessionsRoot: string = DEFAULT_SESSIONS_ROOT,
): string {
	return join(sessionsRoot, getProjectKey(cwd));
}

export function deriveSessionTitle(turns: ConversationTurn[]): string {
	const firstReal = turns.find((t) => !t.isSystemNotice && t.userPrompt.trim() !== '');
	if (!firstReal) return 'Untitled session';
	const singleLine = firstReal.userPrompt.replace(/\s+/g, ' ').trim();
	return singleLine.length > MAX_TITLE_CHARS
		? `${singleLine.slice(0, MAX_TITLE_CHARS - 1)}…`
		: singleLine;
}

export function saveSession(
	session: {
		id: string;
		cwd: string;
		createdAt?: Date;
		turns: ConversationTurn[];
		compactedSummary?: string;
		usage: SessionUsage;
	},
	sessionsRoot: string = DEFAULT_SESSIONS_ROOT,
): boolean {
	// Skip creating ghost sessions when no real conversation or compacted memory exists
	const hasRealContent =
		Boolean(session.compactedSummary) ||
		session.turns.some((t) => !t.isSystemNotice);
	if (!hasRealContent) return false;

	const dir = getProjectSessionsDir(session.cwd, sessionsRoot);
	mkdirSync(dir, { recursive: true });

	const filePath = join(dir, `${session.id}.json`);
	const tmpPath = `${filePath}.tmp`;
	const nowIso = new Date().toISOString();

	let derivedTitle = deriveSessionTitle(session.turns);
	if (derivedTitle === 'Untitled session' && existsSync(filePath)) {
		try {
			const prev = JSON.parse(readFileSync(filePath, 'utf-8')) as { title?: unknown };
			if (typeof prev.title === 'string' && prev.title.trim() !== '') {
				derivedTitle = prev.title;
			}
		} catch {
			// Fallback to summary heading below
		}
	}
	if (derivedTitle === 'Untitled session' && session.compactedSummary) {
		const firstLine = session.compactedSummary
			.split('\n')
			.map((l) => l.replace(/^#+\s*|^-\s*/, '').trim())
			.find((l) => l !== '' && !/^Goal\s*&\s*Constraints$/i.test(l));
		if (firstLine) {
			derivedTitle =
				firstLine.length > MAX_TITLE_CHARS
					? `${firstLine.slice(0, MAX_TITLE_CHARS - 1)}…`
					: firstLine;
		}
	}

	const record = {
		version: 1 as const,
		id: session.id,
		cwd: resolve(session.cwd),
		title: derivedTitle,
		createdAt: (session.createdAt ?? new Date()).toISOString(),
		updatedAt: nowIso,
		...(session.compactedSummary ? { compactedSummary: session.compactedSummary } : {}),
		usage: session.usage,
		turns: session.turns.filter(isWorthSaving).map((t) => ({
			id: t.id,
			userPrompt: t.userPrompt,
			agentResponse: t.agentResponse,
			...(t.segments ? { segments: t.segments } : {}),
			...(t.usage
				? {
						usage: {
							inputTokens: t.usage.inputTokens,
							outputTokens: t.usage.outputTokens,
							totalTokens: t.usage.totalTokens,
						},
					}
				: {}),
			...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
			timestamp: t.timestamp.toISOString(),
			...(t.isSystemNotice ? { isSystemNotice: true } : {}),
			...(t.modelMessages ? { modelMessages: stripBinaries(t.modelMessages) } : {}),
			...(t.modelRef ? { modelRef: t.modelRef } : {}),
			...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}),
		})),
	};

	try {
		writeFileSync(tmpPath, JSON.stringify(record, null, 2), 'utf-8');
		renameSync(tmpPath, filePath);
		return true;
	} catch {
		try {
			if (existsSync(tmpPath)) rmSync(tmpPath);
		} catch {
			// Ignore cleanup failure
		}
		return false;
	}
}

export function listSessions(
	cwd: string,
	sessionsRoot: string = DEFAULT_SESSIONS_ROOT,
): SessionSummary[] {
	const dir = getProjectSessionsDir(cwd, sessionsRoot);
	if (!existsSync(dir)) return [];

	const summaries: SessionSummary[] = [];
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}

	for (const file of entries) {
		if (!file.endsWith('.json')) continue;
		try {
			const raw = readFileSync(join(dir, file), 'utf-8');
			const parsed = SessionRecordSchema.safeParse(JSON.parse(raw));
			if (!parsed.success) continue;
			const rec = parsed.data;
			const turnCount = rec.turns.filter((t) => !t.isSystemNotice).length;
			summaries.push({
				id: rec.id,
				title: rec.title,
				cwd: rec.cwd,
				createdAt: new Date(rec.createdAt),
				updatedAt: new Date(rec.updatedAt),
				turnCount,
				totalTokens: rec.usage.totalTokens,
				hasSummary: Boolean(rec.compactedSummary),
			});
		} catch {
			continue;
		}
	}

	return summaries.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

/** Drops the detailed record if any part is unreadable; the turn then replays as a summary. */
function restoreMessages(raw: unknown[] | undefined): ModelMessage[] | undefined {
	if (!raw || !raw.every((m) => modelMessageSchema.safeParse(m).success)) return undefined;
	return raw as ModelMessage[];
}

export function loadSession(
	cwd: string,
	sessionId: string,
	sessionsRoot: string = DEFAULT_SESSIONS_ROOT,
): SessionData | null {
	const filePath = join(getProjectSessionsDir(cwd, sessionsRoot), `${sessionId}.json`);
	if (!existsSync(filePath)) return null;

	try {
		const raw = readFileSync(filePath, 'utf-8');
		const parsed = SessionRecordSchema.safeParse(JSON.parse(raw));
		if (!parsed.success) return null;
		const rec = parsed.data;
		return {
			id: rec.id,
			cwd: rec.cwd,
			title: rec.title,
			createdAt: new Date(rec.createdAt),
			updatedAt: new Date(rec.updatedAt),
			compactedSummary: rec.compactedSummary,
			usage: rec.usage,
			turns: rec.turns.map((t) => ({
				id: t.id,
				userPrompt: t.userPrompt,
				agentResponse: t.agentResponse,
				segments: t.segments as Segment[] | undefined,
				usage: t.usage as ConversationTurn['usage'],
				durationMs: t.durationMs,
				timestamp: new Date(t.timestamp),
				isSystemNotice: t.isSystemNotice,
				modelMessages: restoreMessages(t.modelMessages),
				modelRef: t.modelRef,
				costUsd: t.costUsd,
			})),
		};
	} catch {
		return null;
	}
}

export function deleteSession(
	cwd: string,
	sessionId: string,
	sessionsRoot: string = DEFAULT_SESSIONS_ROOT,
): boolean {
	const filePath = join(getProjectSessionsDir(cwd, sessionsRoot), `${sessionId}.json`);
	if (!existsSync(filePath)) return false;
	try {
		rmSync(filePath);
		return true;
	} catch {
		return false;
	}
}

export function formatRelativeTime(date: Date, now: Date = new Date()): string {
	const diffSec = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
	if (diffSec < 60) return 'just now';
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr}h ago`;
	const diffDays = Math.floor(diffHr / 24);
	return `${diffDays}d ago`;
}
