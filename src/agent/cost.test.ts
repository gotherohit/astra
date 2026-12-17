import { describe, expect, test } from 'vitest';
import { estimateCostUsd, formatCostUsd, lookupModelPricing } from './cost.js';

describe('Live Cost Estimator', () => {
	test('looks up pricing across major providers and treats ollama/local as free', () => {
		expect(lookupModelPricing('claude-sonnet-4-5', 'anthropic')).toEqual({
			inputPerMillion: 3,
			outputPerMillion: 15,
		});
		expect(lookupModelPricing('anthropic/claude-opus-4', 'openrouter')).toEqual({
			inputPerMillion: 15,
			outputPerMillion: 75,
		});
		expect(lookupModelPricing('gemini-2.5-flash', 'google')).toEqual({
			inputPerMillion: 0.15,
			outputPerMillion: 0.6,
		});
		expect(lookupModelPricing('qwen2.5-coder:14b', 'ollama')).toEqual({
			inputPerMillion: 0,
			outputPerMillion: 0,
		});
		expect(lookupModelPricing('totally-unknown-custom-model', 'openai')).toBeNull();
	});

	test('computes accurate USD cost and formats edge cases cleanly', () => {
		// 100k input @ $3/M ($0.30) + 10k output @ $15/M ($0.15) = $0.45
		const usd = estimateCostUsd(
			'claude-sonnet-4-5',
			{ inputTokens: 100_000, outputTokens: 10_000 },
			'anthropic',
		);
		expect(usd).toBeCloseTo(0.45, 6);
		expect(formatCostUsd(usd)).toBe('$0.450');

		expect(formatCostUsd(0)).toBe('$0.00');
		expect(formatCostUsd(0.00002)).toBe('<$0.0001');
		expect(formatCostUsd(0.0042)).toBe('$0.0042');
		expect(formatCostUsd(null)).toBe('');
	});
});
