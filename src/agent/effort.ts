import type { streamText } from 'ai';
import type { ReasoningEffort } from '../config/config.js';
import type { ProviderInfo } from '../config/registry.js';
import type { ModelMeta } from '../config/catalog.js';

export type SdkAdapter = ProviderInfo['sdkAdapter'];
export type StreamProviderOptions = Parameters<typeof streamText>[0]['providerOptions'];

export interface EffortMapping {
	supported: boolean;
	providerOptions?: StreamProviderOptions;
	note: string;
}

/** What we know about the active model, used to avoid sending options it would reject. */
export interface EffortContext {
	meta?: ModelMeta;
	/** True for user-defined endpoints, where nothing is assumed. */
	custom?: boolean;
}

/** Picks the closest level the model accepts ("medium" on a low/high/max model becomes "high"). */
function nearestEffort(effort: ReasoningEffort, accepted: string[]): string | undefined {
	if (accepted.includes(effort)) return effort;
	const order = effort === 'low' ? ['minimal', 'medium', 'high'] : ['high', 'max', 'low'];
	return order.find((e) => accepted.includes(e));
}

export function supportsReasoningEffort(sdkAdapter: SdkAdapter, context: EffortContext = {}): boolean {
	if (sdkAdapter === 'openai-compatible') return (context.meta?.efforts?.length ?? 0) > 0;
	if (context.custom) return context.meta?.reasoning === true;
	return (
		sdkAdapter === 'anthropic' ||
		sdkAdapter === 'openai' ||
		sdkAdapter === 'google' ||
		sdkAdapter === 'google-vertex'
	);
}

/**
 * Maps Astra's unified ReasoningEffort level to the active provider's native
 * SDK options. OpenAI-compatible and custom endpoints get an effort only when the
 * model is known to accept one, so unsupported fields are never sent over the wire.
 */
export function buildProviderOptions(
	sdkAdapter: SdkAdapter,
	effort: ReasoningEffort,
	context: EffortContext = {},
): EffortMapping {
	if (context.custom && sdkAdapter !== 'openai-compatible' && !context.meta?.reasoning) {
		return {
			supported: false,
			providerOptions: undefined,
			note: 'Custom endpoint: uses the model default.',
		};
	}
	switch (sdkAdapter) {
		case 'anthropic':
			if (effort === 'auto') {
				return {
					supported: true,
					providerOptions: {
						anthropic: {
							thinking: { type: 'adaptive', display: 'summarized' },
						},
					},
					note: 'Anthropic adaptive thinking (auto effort, summarized display).',
				};
			}
			return {
				supported: true,
				providerOptions: {
					anthropic: {
						effort,
						thinking: { type: 'adaptive', display: 'summarized' },
					},
				},
				note: `Anthropic effort="${effort}" with summarized thinking.`,
			};

		case 'openai':
			if (effort === 'auto') {
				return {
					supported: true,
					providerOptions: undefined,
					note: 'OpenAI default reasoning effort.',
				};
			}
			return {
				supported: true,
				providerOptions: {
					openai: {
						reasoningEffort: effort,
					},
				},
				note: `OpenAI reasoningEffort="${effort}".`,
			};

		case 'google':
		case 'google-vertex': {
			const label = sdkAdapter === 'google-vertex' ? 'Google Vertex AI' : 'Google Gemini';
			if (effort === 'auto') {
				return {
					supported: true,
					providerOptions: {
						google: {
							thinkingConfig: { includeThoughts: true },
						},
					},
					note: `${label} default thinking level with thought summaries.`,
				};
			}
			return {
				supported: true,
				providerOptions: {
					google: {
						thinkingConfig: {
							thinkingLevel: effort,
							includeThoughts: true,
						},
					},
				},
				note: `${label} thinkingLevel="${effort}" with thought summaries.`,
			};
		}

		case 'openai-compatible': {
			const accepted = context.meta?.efforts ?? [];
			const level = effort === 'auto' ? undefined : nearestEffort(effort, accepted);
			if (accepted.length > 0) {
				return {
					supported: true,
					providerOptions: level ? { openaiCompatible: { reasoningEffort: level } } : undefined,
					note: level ? `reasoning_effort="${level}".` : 'Model default reasoning effort.',
				};
			}
			return {
				supported: false,
				providerOptions: undefined,
				note: 'Not configurable for OpenAI-compatible providers — uses model default.',
			};
		}
	}
}
