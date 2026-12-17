import { generateText, type LanguageModel, type LanguageModelUsage, type ModelMessage } from 'ai';
import type { Attachment, ConversationTurn } from './types.js';
import type { StreamProviderOptions } from './effort.js';
import { isUnsupportedProviderOptionError } from './errors.js';

export const MAX_TOOL_OUTPUT_CHARS = 16_000;
export const MAX_HISTORY_CHARS = 60_000;
export const AUTO_COMPACT_THRESHOLD_CHARS = 45_000;
export const MAX_HISTORY_TURNS = 20;
export const DEFAULT_KEEP_RECENT_TURNS = 2;

export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/**
 * Builds a concise one-line summary of tools executed in a prior turn so
 * subsequent turns always know which pages, files, or commands actually ran.
 */
export function summarizeTurnTools(turn: ConversationTurn): string {
	if (!turn.segments || turn.segments.length === 0) return '';
	const calls: string[] = [];
	for (const seg of turn.segments) {
		if (seg.type === 'tool-call') {
			const sum = (seg.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 70);
			calls.push(sum ? `${seg.toolName}(${sum})` : seg.toolName);
		}
	}
	if (calls.length === 0) return '';
	const joined = calls.slice(0, 8).join(', ');
	const extra = calls.length > 8 ? ` +${calls.length - 8} more` : '';
	return `[Verified tools executed in this turn: ${joined}${extra}]`;
}

/**
 * Truncates oversized tool output before sending it back to the LLM.
 * Keeps both the beginning and end so trailing errors/summaries are preserved.
 */
export function truncateForModel(output: string, maxChars: number = MAX_TOOL_OUTPUT_CHARS): string {
	if (output.length <= maxChars) return output;
	const headChars = Math.floor(maxChars * 0.65);
	const tailChars = maxChars - headChars;
	const omitted = output.length - maxChars;
	return (
		`${output.slice(0, headChars)}\n\n` +
		`… [${omitted} characters omitted for token efficiency] …\n\n` +
		`${output.slice(output.length - tailChars)}`
	);
}

/**
 * Serializes a single turn including a concise trace of tool calls & outcomes
 * so compaction preserves exact file paths, edits, and command/test results.
 */
export function serializeTurnForCompaction(turn: ConversationTurn): string {
	const lines: string[] = [`User: ${turn.userPrompt}`];

	if (turn.segments && turn.segments.length > 0) {
		const toolTrace: string[] = [];
		for (const seg of turn.segments) {
			if (seg.type === 'tool-call') {
				const summary = seg.summary ?? JSON.stringify(seg.input);
				toolTrace.push(`- Called ${seg.toolName}(${summary})`);
			} else if (seg.type === 'tool-result') {
				const snippet = seg.output.replace(/\s+/g, ' ').trim().slice(0, 180);
				toolTrace.push(`  -> ${seg.isError ? '[ERROR] ' : ''}${snippet}`);
			}
		}
		if (toolTrace.length > 0) {
			lines.push(`Tools used:\n${toolTrace.join('\n')}`);
		}
	}

	lines.push(`Assistant: ${turn.agentResponse}`);
	return lines.join('\n');
}

export function estimateHistoryChars(history: ConversationTurn[]): number {
	return history
		.filter((t) => !t.isSystemNotice)
		.reduce((sum, t) => sum + t.userPrompt.length + t.agentResponse.length, 0);
}

/**
 * Returns true when conversation history is approaching the context budget
 * and has enough turns to compact older turns while preserving recent ones.
 */
export function shouldAutoCompact(
	history: ConversationTurn[],
	thresholdChars: number = AUTO_COMPACT_THRESHOLD_CHARS,
): boolean {
	const realTurns = history.filter((t) => !t.isSystemNotice);
	if (realTurns.length <= DEFAULT_KEEP_RECENT_TURNS) return false;
	return estimateHistoryChars(realTurns) >= thresholdChars;
}

/**
 * Converts conversation history into a bounded ModelMessage[] array to avoid
 * unbounded token growth while preserving recent context and any compacted summary.
 */
export function buildBoundedMessages(
	history: ConversationTurn[],
	prompt: string,
	options: {
		compactedSummary?: string;
		maxChars?: number;
		maxTurns?: number;
		attachments?: Attachment[];
	} = {},
): ModelMessage[] {
	const maxChars = options.maxChars ?? MAX_HISTORY_CHARS;
	const maxTurns = options.maxTurns ?? MAX_HISTORY_TURNS;

	const realTurns = history.filter((t) => !t.isSystemNotice);
	const recentSlice = realTurns.slice(-maxTurns);

	const selectedTurns: ConversationTurn[] = [];
	let usedChars = 0;

	for (let i = recentSlice.length - 1; i >= 0; i--) {
		const turn = recentSlice[i]!;
		const turnChars = turn.userPrompt.length + turn.agentResponse.length;
		if (selectedTurns.length > 0 && usedChars + turnChars > maxChars) {
			break;
		}
		selectedTurns.unshift(turn);
		usedChars += turnChars;
	}

	const messages: ModelMessage[] = [];

	if (options.compactedSummary && options.compactedSummary.trim() !== '') {
		messages.push({
			role: 'user',
			content: `[Working memory from earlier compacted turns]\n${options.compactedSummary.trim()}`,
		});
		messages.push({
			role: 'assistant',
			content: 'Understood. I have the compacted working memory and will build on it.',
		});
	}

	const omittedCount = realTurns.length - selectedTurns.length;
	if (omittedCount > 0) {
		messages.push({
			role: 'user',
			content: `[Note: ${omittedCount} older conversation turn(s) omitted to stay within context budget.]`,
		});
		messages.push({
			role: 'assistant',
			content: 'Acknowledged.',
		});
	}

	for (const turn of selectedTurns) {
		messages.push({ role: 'user', content: turn.userPrompt });
		const toolHeader = summarizeTurnTools(turn);
		messages.push({
			role: 'assistant',
			content: toolHeader ? `${toolHeader}\n\n${turn.agentResponse}` : turn.agentResponse,
		});
	}

	const attachments = options.attachments ?? [];
	const textAttachments = attachments.filter((a) => a.kind === 'text' && a.text !== undefined);
	const binaryAttachments = attachments.filter(
		(a) => (a.kind === 'image' || a.kind === 'pdf') && a.data !== undefined,
	);

	const finalPromptText =
		textAttachments.length > 0
			? `${prompt}\n\n[Attached files]\n${textAttachments
					.map((a) => `<file name="${a.name}" type="${a.mediaType}">\n${a.text ?? ''}\n</file>`)
					.join('\n\n')}`
			: prompt;

	if (binaryAttachments.length === 0) {
		messages.push({ role: 'user', content: finalPromptText });
		return messages;
	}

	const parts: Array<
		| { type: 'text'; text: string }
		| { type: 'image'; image: Uint8Array; mediaType: string }
		| { type: 'file'; data: Uint8Array; mediaType: string; filename?: string }
	> = [{ type: 'text', text: finalPromptText }];

	for (const att of binaryAttachments) {
		if (att.kind === 'image' && att.data) {
			parts.push({ type: 'image', image: att.data, mediaType: att.mediaType });
		} else if (att.kind === 'pdf' && att.data) {
			parts.push({
				type: 'file',
				data: att.data,
				mediaType: att.mediaType,
				filename: att.name,
			});
		}
	}

	messages.push({ role: 'user', content: parts });
	return messages;
}

export interface CompactOptions {
	existingSummary?: string;
	focus?: string;
	keepRecentTurns?: number;
	providerOptions?: StreamProviderOptions;
	signal?: AbortSignal;
}

export interface CompactResult {
	summary: string;
	compactedTurnCount: number;
	keptTurns: ConversationTurn[];
	estimatedTokensBefore: number;
	estimatedTokensAfter: number;
	savedPercent: number;
	usage?: LanguageModelUsage;
}

const COMPACTION_SYSTEM_PROMPT = `You are compacting an active terminal coding/research session into crisp, factual working memory so an AI agent can resume seamlessly without losing critical state.

Output ONLY the following concise Markdown sections (omit any section that is truly empty):
## Goal & Constraints
- User's objective, preferences, and constraints.
## Key Decisions
- Architectural or design choices already agreed on.
## Files Read / Modified
- Exact file paths and what was created, edited, or discovered in each.
## Verified State
- Commands, builds, or tests run and their exact pass/fail outcome.
## Open Issues / Blockers
- Unresolved errors, edge cases, or pending questions.
## Next Steps
- Immediate next actions remaining.

Rules:
- Preserve exact file paths, identifiers, error codes, and command names.
- Never invent facts or omit failed commands.
- Keep it compact and information-dense (no conversational filler).`;

/**
 * Industry-grade compaction:
 * - Preserves tool call/file-edit traces in the compaction input
 * - Retains the most recent turns verbatim (sliding window) when history has >2 turns
 * - Supports custom focus instructions (`/compact focus on ...`)
 * - Uses low-effort provider options with automatic fallback for legacy models
 * - Reports estimated before/after token savings
 */
export async function compactConversation(
	history: ConversationTurn[],
	model: LanguageModel,
	options: CompactOptions = {},
): Promise<CompactResult> {
	const realTurns = history.filter((t) => !t.isSystemNotice);
	const requestedKeep = options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS;
	// If user explicitly compacts a short 1-2 turn session, compact all turns; otherwise keep recent verbatim
	const keepCount = realTurns.length > requestedKeep ? requestedKeep : 0;

	const turnsToCompact = keepCount > 0 ? realTurns.slice(0, -keepCount) : realTurns;
	const keptTurns = keepCount > 0 ? realTurns.slice(-keepCount) : [];

	const transcriptParts: string[] = [];
	if (options.existingSummary && options.existingSummary.trim() !== '') {
		transcriptParts.push(`Prior working memory:\n${options.existingSummary.trim()}`);
	}
	for (const t of turnsToCompact) {
		transcriptParts.push(serializeTurnForCompaction(t));
	}

	const rawTranscript = transcriptParts.join('\n\n---\n\n');
	const estimatedTokensBefore = estimateTokens(rawTranscript);
	const boundedTranscript = truncateForModel(rawTranscript, 48_000);

	const system = options.focus
		? `${COMPACTION_SYSTEM_PROMPT}\n\nAdditional user focus instructions: ${options.focus}`
		: COMPACTION_SYSTEM_PROMPT;

	const runSummarize = (providerOptions?: StreamProviderOptions) =>
		generateText({
			model,
			abortSignal: options.signal,
			system,
			prompt: boundedTranscript,
			...(providerOptions !== undefined ? { providerOptions } : {}),
		});

	let result;
	try {
		result = await runSummarize(options.providerOptions);
	} catch (err) {
		if (options.providerOptions !== undefined && isUnsupportedProviderOptionError(err)) {
			result = await runSummarize(undefined);
		} else {
			throw err;
		}
	}

	const summary = result.text.trim();
	const estimatedTokensAfter = estimateTokens(summary);
	const savedPercent =
		estimatedTokensBefore > 0
			? Math.max(
					0,
					Math.round(((estimatedTokensBefore - estimatedTokensAfter) / estimatedTokensBefore) * 100),
				)
			: 0;

	return {
		summary,
		compactedTurnCount: turnsToCompact.length,
		keptTurns,
		estimatedTokensBefore,
		estimatedTokensAfter,
		savedPercent,
		usage: result.usage,
	};
}
