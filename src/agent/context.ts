import { generateText, type LanguageModel, type LanguageModelUsage, type ModelMessage } from 'ai';
import type { Attachment, ConversationTurn } from './types.js';
import type { StreamProviderOptions } from './effort.js';
import { isUnsupportedProviderOptionError } from './errors.js';

type AssistantMessage = Extract<ModelMessage, { role: 'assistant' }>;
type ToolMessage = Extract<ModelMessage, { role: 'tool' }>;

export const MAX_TOOL_OUTPUT_CHARS = 16_000;
const CHARS_PER_TOKEN = 4;
/** Rough size of one image or PDF, which providers bill by area rather than by bytes. */
const BINARY_PART_CHARS = 6_000;
const FALLBACK_CONTEXT_WINDOW = 128_000;
/** Share of the model's window that past turns may fill, and where compaction starts. */
const HISTORY_SHARE = 0.6;
const AUTO_COMPACT_SHARE = 0.5;
const PRUNED_TOOL_OUTPUT_CHARS = 1_000;
export const CLEARED_TOOL_OUTPUT =
	'[Old tool output cleared to free up context. Run the tool again if you need it.]';

export const historyBudgetChars = (contextWindow: number = FALLBACK_CONTEXT_WINDOW): number =>
	Math.floor(contextWindow * HISTORY_SHARE * CHARS_PER_TOKEN);
export const autoCompactThresholdChars = (contextWindow: number = FALLBACK_CONTEXT_WINDOW): number =>
	Math.floor(contextWindow * AUTO_COMPACT_SHARE * CHARS_PER_TOKEN);
export const DEFAULT_KEEP_RECENT_TURNS = 2;

export function estimateTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Approximate size of messages in characters, counting binaries at a fixed size. */
export function measureChars(value: unknown): number {
	if (typeof value === 'string') return value.length;
	if (typeof value !== 'object' || value === null) return 4;
	if (value instanceof Uint8Array) return BINARY_PART_CHARS;
	if (Array.isArray(value)) return value.reduce<number>((sum, v) => sum + measureChars(v), 0);
	const obj = value as Record<string, unknown>;
	if (obj.type === 'file' || obj.type === 'image') return BINARY_PART_CHARS;
	return Object.entries(obj).reduce((sum, [k, v]) => sum + k.length + measureChars(v), 0);
}

function mapToolOutputs(
	message: ToolMessage,
	map: (text: string) => string,
): ToolMessage {
	return {
		...message,
		content: message.content.map((part) => {
			if (part.type !== 'tool-result') return part;
			const { output } = part;
			if (output.type === 'text') {
				return { ...part, output: { ...output, value: map(output.value) } };
			}
			if (output.type === 'content') {
				const text = output.value.map((v) => (v.type === 'text' ? v.text : '[image]')).join('\n');
				return { ...part, output: { type: 'text' as const, value: map(text) } };
			}
			return part;
		}),
	};
}

/** Replaces images and PDFs with a note; used for saved sessions and past screenshots. */
export function stripBinaries(messages: ModelMessage[]): ModelMessage[] {
	return messages.map((m): ModelMessage => {
		if (m.role === 'tool') {
			const hasMedia = m.content.some((p) => p.type === 'tool-result' && p.output.type === 'content');
			return hasMedia ? mapToolOutputs(m, (t) => t) : m;
		}
		if (m.role === 'user' && Array.isArray(m.content)) {
			return {
				...m,
				content: m.content.map((p) =>
					p.type === 'text' ? p : { type: 'text' as const, text: '[file attached earlier]' },
				),
			};
		}
		return m;
	});
}

/**
 * Removes what only the original model can read: signed or encrypted reasoning and
 * provider item IDs. Text, tool calls and tool results stay.
 */
function toPortable(messages: ModelMessage[]): ModelMessage[] {
	const out: ModelMessage[] = [];
	for (const m of messages) {
		const { providerOptions: _drop, ...rest } = m;
		if (m.role !== 'assistant' || typeof m.content === 'string') {
			out.push(rest as ModelMessage);
			continue;
		}
		const content = m.content
			.filter((p) => p.type !== 'reasoning')
			.map((p) => {
				const { providerOptions: _options, ...part } = p as typeof p & { providerOptions?: unknown };
				return part;
			}) as Exclude<AssistantMessage['content'], string>;
		if (content.length > 0) out.push({ role: 'assistant', content });
	}
	return out;
}

/** A past turn exactly as it happened, or null for turns saved before Astra kept them. */
function replayTurn(turn: ConversationTurn, options: { modelRef?: string; portable?: boolean }): ModelMessage[] | null {
	if (!turn.modelMessages || turn.modelMessages.length === 0) return null;
	const isSameModel = options.modelRef !== undefined && turn.modelRef === options.modelRef;
	const messages = stripBinaries(
		options.portable || !isSameModel ? toPortable(turn.modelMessages) : turn.modelMessages,
	);
	// A cancelled or failed turn ends with tool results; close it so roles keep alternating.
	if (messages[messages.length - 1]?.role !== 'assistant') {
		messages.push({ role: 'assistant', content: turn.agentResponse || '(No reply.)' });
	}
	return messages;
}

function summarizedTurn(turn: ConversationTurn): ModelMessage[] {
	const toolHeader = summarizeTurnTools(turn);
	return [
		{ role: 'user', content: turn.userPrompt },
		{
			role: 'assistant',
			content: toolHeader ? `${toolHeader}\n\n${turn.agentResponse}` : turn.agentResponse,
		},
	];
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
				const snippet = seg.output.replace(/\s+/g, ' ').trim().slice(0, 400);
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
		.reduce(
			(sum, t) =>
				sum +
				(t.modelMessages
					? measureChars(t.modelMessages)
					: t.userPrompt.length + t.agentResponse.length),
			0,
		);
}

/**
 * Returns true when conversation history is approaching the context budget
 * and has enough turns to compact older turns while preserving recent ones.
 */
export function shouldAutoCompact(
	history: ConversationTurn[],
	thresholdChars: number = autoCompactThresholdChars(),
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
		/** Current "provider/model"; reasoning is replayed only to the model that wrote it. */
		modelRef?: string;
		/** Always drop provider-specific parts (OpenAI item IDs expire on the server). */
		portable?: boolean;
	} = {},
): ModelMessage[] {
	const maxChars = options.maxChars ?? historyBudgetChars();
	const maxTurns = options.maxTurns ?? Number.MAX_SAFE_INTEGER;

	const realTurns = history.filter((t) => !t.isSystemNotice);
	const recentSlice = realTurns.slice(-maxTurns);

	// Newest first: whole turn, then the turn with long tool output cut, then a short summary.
	const selectedTurns: ModelMessage[][] = [];
	let usedChars = 0;
	for (let i = recentSlice.length - 1; i >= 0; i--) {
		const turn = recentSlice[i]!;
		const full = replayTurn(turn, options);
		const forms = full
			? [
					full,
					full.map((m) =>
						m.role === 'tool'
							? mapToolOutputs(m, (t) => truncateForModel(t, PRUNED_TOOL_OUTPUT_CHARS))
							: m,
					),
					summarizedTurn(turn),
				]
			: [summarizedTurn(turn)];
		const fitting = forms.find((f) => usedChars + measureChars(f) <= maxChars);
		if (!fitting && selectedTurns.length > 0) break;
		const chosen = fitting ?? forms[forms.length - 1]!;
		selectedTurns.unshift(chosen);
		usedChars += measureChars(chosen);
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

	for (const turnMessages of selectedTurns) messages.push(...turnMessages);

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
	/** Tokens the summarising model can hold. */
	contextWindow?: number;
	maxOutputTokens?: number;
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

async function summarize(transcript: string, model: LanguageModel, options: CompactOptions) {
	const system = options.focus
		? `${COMPACTION_SYSTEM_PROMPT}\n\nAdditional user focus instructions: ${options.focus}`
		: COMPACTION_SYSTEM_PROMPT;
	const prompt = truncateForModel(
		transcript,
		historyBudgetChars(options.contextWindow ?? FALLBACK_CONTEXT_WINDOW),
	);
	const run = (providerOptions?: StreamProviderOptions) =>
		generateText({
			model,
			abortSignal: options.signal,
			system,
			prompt,
			...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
			...(providerOptions !== undefined ? { providerOptions } : {}),
		});
	try {
		return await run(options.providerOptions);
	} catch (err) {
		if (options.providerOptions !== undefined && isUnsupportedProviderOptionError(err)) {
			return run(undefined);
		}
		throw err;
	}
}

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
	const result = await summarize(rawTranscript, model, options);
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

// ---------- Keeping a single long run inside the context window ----------

/** Clears tool output older than the most recent `protectChars`. Returns new messages. */
export function clearOldToolOutputs(messages: ModelMessage[], protectChars: number): ModelMessage[] {
	const out = [...messages];
	let seen = 0;
	for (let i = out.length - 1; i >= 0; i--) {
		const message = out[i]!;
		if (message.role !== 'tool') continue;
		const isRecent = seen < protectChars;
		seen += measureChars(message.content);
		if (isRecent) continue;
		out[i] = mapToolOutputs(message, (t) => (t.length > 400 ? CLEARED_TOOL_OUTPUT : t));
	}
	return out;
}

function serializeMessages(messages: ModelMessage[]): string {
	const lines: string[] = [];
	for (const m of messages) {
		if (typeof m.content === 'string') {
			lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`);
			continue;
		}
		for (const part of m.content) {
			if (part.type === 'text') {
				lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${part.text}`);
			} else if (part.type === 'tool-call') {
				lines.push(`- Called ${part.toolName}(${truncateForModel(JSON.stringify(part.input), 1_500)})`);
			} else if (part.type === 'tool-result' && part.output.type === 'text') {
				lines.push(`  -> ${truncateForModel(part.output.value, 1_500)}`);
			}
		}
	}
	return lines.join('\n');
}

/**
 * Summarises everything but the latest steps of a running task. `turnStart` is the index
 * of the current prompt, which is kept word for word. Returns null when there is nothing
 * old enough to summarise.
 */
export async function compactRunningTask(
	messages: ModelMessage[],
	turnStart: number,
	keepChars: number,
	model: LanguageModel,
	options: CompactOptions = {},
): Promise<{ messages: ModelMessage[]; turnStart: number; summary: string; usage?: LanguageModelUsage } | null> {
	// Cut only before an assistant message, so a tool call is never separated from its result.
	let cut = messages.length;
	let kept = 0;
	for (let i = messages.length - 1; i > turnStart; i--) {
		kept += measureChars(messages[i]);
		if (kept > keepChars) break;
		if (messages[i]!.role === 'assistant') cut = i;
	}
	const older = [...messages.slice(0, turnStart), ...messages.slice(turnStart, cut)];
	if (cut <= turnStart + 1 && turnStart === 0) return null;

	const result = await summarize(serializeMessages(older), model, options);
	const summary = result.text.trim();
	if (summary === '') return null;
	return {
		summary,
		turnStart: 2,
		usage: result.usage,
		messages: [
			{ role: 'user', content: `[Working memory from earlier work]\n${summary}` },
			{ role: 'assistant', content: 'Understood. I will continue from this working memory.' },
			messages[turnStart]!,
			...messages.slice(cut),
		],
	};
}
