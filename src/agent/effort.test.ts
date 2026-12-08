import { describe, test, expect } from 'vitest';
import { buildProviderOptions, supportsReasoningEffort } from './effort.js';

describe('reasoning effort mapping', () => {
	test('maps Anthropic effort with summarized adaptive thinking', () => {
		expect(supportsReasoningEffort('anthropic')).toBe(true);
		const med = buildProviderOptions('anthropic', 'medium');
		expect(med.supported).toBe(true);
		expect(med.providerOptions).toEqual({
			anthropic: {
				effort: 'medium',
				thinking: { type: 'adaptive', display: 'summarized' },
			},
		});

		const auto = buildProviderOptions('anthropic', 'auto');
		expect(auto.providerOptions).toEqual({
			anthropic: {
				thinking: { type: 'adaptive', display: 'summarized' },
			},
		});
	});

	test('maps OpenAI reasoningEffort and leaves auto unset', () => {
		expect(supportsReasoningEffort('openai')).toBe(true);
		expect(buildProviderOptions('openai', 'low').providerOptions).toEqual({
			openai: { reasoningEffort: 'low' },
		});
		expect(buildProviderOptions('openai', 'auto').providerOptions).toBeUndefined();
	});

	test('maps Google Gemini and Google Vertex AI thinkingLevel with includeThoughts', () => {
		expect(supportsReasoningEffort('google')).toBe(true);
		expect(supportsReasoningEffort('google-vertex')).toBe(true);
		expect(buildProviderOptions('google', 'high').providerOptions).toEqual({
			google: {
				thinkingConfig: { thinkingLevel: 'high', includeThoughts: true },
			},
		});
		expect(buildProviderOptions('google-vertex', 'medium').providerOptions).toEqual({
			google: {
				thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true },
			},
		});
	});

	test('marks openai-compatible providers as unsupported and omits providerOptions', () => {
		expect(supportsReasoningEffort('openai-compatible')).toBe(false);
		const res = buildProviderOptions('openai-compatible', 'medium');
		expect(res.supported).toBe(false);
		expect(res.providerOptions).toBeUndefined();
	});
});
