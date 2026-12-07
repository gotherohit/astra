import { generateText, type LanguageModel, type LanguageModelUsage, type ModelMessage } from 'ai';
import type { ConversationTurn } from './types.js';

export const MAX_TOOL_OUTPUT_CHARS = 16_000;
export const MAX_HISTORY_CHARS = 60_000;
export const MAX_HISTORY_TURNS = 20;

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
	} = {},
): ModelMessage[] {
	const maxChars = options.maxChars ?? MAX_HISTORY_CHARS;
	const maxTurns = options.maxTurns ?? MAX_HISTORY_TURNS;

	// Skip local UI/command notices when sending context to the model
	const realTurns = history.filter((t) => !t.isSystemNotice);
	const recentSlice = realTurns.slice(-maxTurns);

	const selectedTurns: ConversationTurn[] = [];
	let usedChars = 0;

	// Walk newest -> oldest so recent turns always win the budget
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
			content: `[Conversation summary of earlier turns]\n${options.compactedSummary.trim()}`,
		});
		messages.push({
			role: 'assistant',
			content: 'Understood. I have the context from our earlier conversation.',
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
		messages.push({ role: 'assistant', content: turn.agentResponse });
	}

	messages.push({ role: 'user', content: prompt });
	return messages;
}

/**
 * Summarizes prior conversation history into a compact working memory for `/compact`.
 */
export async function compactConversation(
	history: ConversationTurn[],
	model: LanguageModel,
	options: { existingSummary?: string; signal?: AbortSignal } = {},
): Promise<{ summary: string; usage?: LanguageModelUsage }> {
	const realTurns = history.filter((t) => !t.isSystemNotice);
	const transcriptParts: string[] = [];

	if (options.existingSummary) {
		transcriptParts.push(`Prior summary:\n${options.existingSummary}`);
	}
	for (const t of realTurns) {
		transcriptParts.push(`User: ${t.userPrompt}\nAssistant: ${t.agentResponse}`);
	}

	const transcript = truncateForModel(transcriptParts.join('\n\n---\n\n'), 40_000);

	const result = await generateText({
		model,
		abortSignal: options.signal,
		system:
			'Summarize this terminal coding/research session concisely so an AI agent can continue seamlessly. ' +
			'Preserve: user goals, key file paths, changes made, decisions, errors/blockers, and pending tasks. ' +
			'Use tight bullet points. Do not include fluff.',
		prompt: transcript,
	});

	return {
		summary: result.text.trim(),
		usage: result.usage,
	};
}
