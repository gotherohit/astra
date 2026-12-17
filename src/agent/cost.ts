export interface ModelPricing {
	/** USD per 1,000,000 input tokens */
	inputPerMillion: number;
	/** USD per 1,000,000 output tokens */
	outputPerMillion: number;
}

const PRICING_RULES: Array<{ match: RegExp; pricing: ModelPricing }> = [
	// Local / free models
	{ match: /(llama|qwen|mistral|phi|gemma|deepseek-r1:)/i, pricing: { inputPerMillion: 0, outputPerMillion: 0 } },
	// Anthropic Claude
	{ match: /claude.*opus/i, pricing: { inputPerMillion: 15, outputPerMillion: 75 } },
	{ match: /claude.*sonnet/i, pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
	{ match: /claude.*haiku/i, pricing: { inputPerMillion: 0.8, outputPerMillion: 4 } },
	// OpenAI
	{ match: /gpt-6|astra/i, pricing: { inputPerMillion: 8, outputPerMillion: 40 } },
	{ match: /gpt-5|gpt-4\.1(?!-mini|-nano)/i, pricing: { inputPerMillion: 2.5, outputPerMillion: 10 } },
	{ match: /gpt-4o-mini|gpt-4\.1-mini|o4-mini|o3-mini/i, pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6 } },
	{ match: /gpt-4o/i, pricing: { inputPerMillion: 2.5, outputPerMillion: 10 } },
	{ match: /\bo3\b|\bo1\b/i, pricing: { inputPerMillion: 10, outputPerMillion: 40 } },
	// Google Gemini
	{ match: /gemini.*flash/i, pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6 } },
	{ match: /gemini.*(pro|neon|carbon|hydrogen)/i, pricing: { inputPerMillion: 1.25, outputPerMillion: 10 } },
	// DeepSeek
	{ match: /deepseek.*reasoner|deepseek-r1/i, pricing: { inputPerMillion: 0.55, outputPerMillion: 2.19 } },
	{ match: /deepseek/i, pricing: { inputPerMillion: 0.27, outputPerMillion: 1.1 } },
	// xAI Grok
	{ match: /grok/i, pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
];

export function lookupModelPricing(modelId: string | null | undefined, providerId?: string | null): ModelPricing | null {
	if (providerId === 'ollama') {
		return { inputPerMillion: 0, outputPerMillion: 0 };
	}
	if (!modelId) return null;
	for (const rule of PRICING_RULES) {
		if (rule.match.test(modelId)) {
			return rule.pricing;
		}
	}
	return null;
}

export function estimateCostUsd(
	modelId: string | null | undefined,
	usage: { inputTokens?: number; outputTokens?: number } | undefined,
	providerId?: string | null,
): number | null {
	if (!usage) return null;
	const pricing = lookupModelPricing(modelId, providerId);
	if (!pricing) return null;
	const input = usage.inputTokens ?? 0;
	const output = usage.outputTokens ?? 0;
	return (input / 1_000_000) * pricing.inputPerMillion + (output / 1_000_000) * pricing.outputPerMillion;
}

export function formatCostUsd(usd: number | null): string {
	if (usd === null || !Number.isFinite(usd)) return '';
	if (usd === 0) return '$0.00';
	if (usd < 0.0001) return '<$0.0001';
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(3)}`;
}
