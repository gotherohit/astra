import type { LanguageModelUsage } from 'ai';
import { estimateCostUsd } from './cost.js';
import { AgentRunError, formatAgentError } from './errors.js';
import type { ActiveModel } from './model.js';
import type { AgentOutput, ConversationTurn, Segment, SessionUsage } from './types.js';

/** Turn bookkeeping shared by the terminal UI and Web Studio. */

export const EMPTY_USAGE: SessionUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 };

type ModelId = Pick<ActiveModel, 'providerId' | 'modelId'>;

export function addToSessionUsage(
	session: SessionUsage,
	usage: LanguageModelUsage | undefined,
	model: ModelId,
	turns: number,
): SessionUsage {
	const cost = estimateCostUsd(model.modelId, usage, model.providerId);
	const cached = usage?.inputTokenDetails?.cacheReadTokens ?? 0;
	return {
		inputTokens: session.inputTokens + (usage?.inputTokens ?? 0),
		outputTokens: session.outputTokens + (usage?.outputTokens ?? 0),
		totalTokens: session.totalTokens + (usage?.totalTokens ?? 0),
		turns: session.turns + turns,
		cachedInputTokens: (session.cachedInputTokens ?? 0) + cached,
		// Each turn is priced with the model that ran it, so switching models keeps the total right.
		...(cost !== null || session.costUsd !== undefined
			? { costUsd: (session.costUsd ?? 0) + (cost ?? 0) }
			: {}),
	};
}

/** Session cost; sessions saved by older versions are priced with the current model. */
export function getSessionCostUsd(
	session: SessionUsage,
	model: { providerId: string | null; modelId: string | null },
): number | null {
	return session.costUsd ?? estimateCostUsd(model.modelId, session, model.providerId);
}

export function createTurn(
	output: AgentOutput,
	model: ModelId,
	options: { userPrompt: string; notices?: Segment[]; attachments?: ConversationTurn['attachments'] },
): ConversationTurn {
	const cost = estimateCostUsd(model.modelId, output.usage, model.providerId);
	return {
		id: crypto.randomUUID(),
		userPrompt: options.userPrompt,
		agentResponse: output.response,
		segments: [...(options.notices ?? []), ...output.segments],
		...(options.attachments?.length ? { attachments: options.attachments } : {}),
		usage: output.usage,
		durationMs: output.durationMs,
		timestamp: new Date(),
		modelMessages: output.messages,
		modelRef: `${model.providerId}/${model.modelId}`,
		...(cost !== null ? { costUsd: cost } : {}),
	};
}

/**
 * Turns a run that failed part-way into a normal turn, so its edits, commands and
 * findings stay in the conversation and the user can simply say "continue".
 */
export function recoverPartialOutput(err: unknown): AgentOutput | null {
	if (!(err instanceof AgentRunError)) return null;
	const note = `⚠ ${formatAgentError(err)}\n\nThe work above is kept. Send "continue" to pick up from here.`;
	const { partial } = err;
	return { ...partial, response: partial.response ? `${partial.response}\n\n${note}` : note };
}
