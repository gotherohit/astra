import type { streamText } from 'ai';
import type { ReasoningEffort } from '../config/config.js';
import type { ProviderInfo } from '../config/registry.js';

export type SdkAdapter = ProviderInfo['sdkAdapter'];
export type StreamProviderOptions = Parameters<typeof streamText>[0]['providerOptions'];

export interface EffortMapping {
	supported: boolean;
	providerOptions?: StreamProviderOptions;
	note: string;
}

export function supportsReasoningEffort(sdkAdapter: SdkAdapter): boolean {
	return (
		sdkAdapter === 'anthropic' ||
		sdkAdapter === 'openai' ||
		sdkAdapter === 'google' ||
		sdkAdapter === 'google-vertex'
	);
}

/**
 * Maps Astra's unified ReasoningEffort level to the active provider's native
 * SDK options. Returns `supported: false` and `providerOptions: undefined` for
 * OpenAI-compatible providers so unsupported fields are never sent over the wire.
 */
export function buildProviderOptions(
	sdkAdapter: SdkAdapter,
	effort: ReasoningEffort,
): EffortMapping {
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

		case 'openai-compatible':
			return {
				supported: false,
				providerOptions: undefined,
				note: 'Not configurable for OpenAI-compatible providers — uses model default.',
			};
	}
}
