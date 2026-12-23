import { getEffectiveRegistry, getModelMeta } from '../config/registry.js';

export interface ModelPricing {
	/** USD per 1,000,000 input tokens */
	inputPerMillion: number;
	/** USD per 1,000,000 output tokens */
	outputPerMillion: number;
	/** USD per 1,000,000 input tokens read from / written to the prompt cache */
	cacheReadPerMillion?: number;
	cacheWritePerMillion?: number;
}

export interface CostUsage {
	inputTokens?: number;
	outputTokens?: number;
	inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
}

/** Price from the model catalog. `null` means unknown, which the UI shows as no price rather than $0. */
export function lookupModelPricing(
	modelId: string | null | undefined,
	providerId?: string | null,
): ModelPricing | null {
	if (providerId === 'ollama') {
		return { inputPerMillion: 0, outputPerMillion: 0 };
	}
	if (!modelId || !providerId) return null;
	const meta = getModelMeta(providerId, modelId, getEffectiveRegistry().providers[providerId]);
	if (meta?.in === undefined || meta.out === undefined) return null;
	return {
		inputPerMillion: meta.in,
		outputPerMillion: meta.out,
		...(meta.cacheRead !== undefined ? { cacheReadPerMillion: meta.cacheRead } : {}),
		...(meta.cacheWrite !== undefined ? { cacheWritePerMillion: meta.cacheWrite } : {}),
	};
}

export function estimateCostUsd(
	modelId: string | null | undefined,
	usage: CostUsage | undefined,
	providerId?: string | null,
): number | null {
	if (!usage) return null;
	const pricing = lookupModelPricing(modelId, providerId);
	if (!pricing) return null;
	const read = usage.inputTokenDetails?.cacheReadTokens ?? 0;
	const write = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
	const fresh = Math.max(0, (usage.inputTokens ?? 0) - read - write);
	return (
		(fresh * pricing.inputPerMillion +
			read * (pricing.cacheReadPerMillion ?? pricing.inputPerMillion) +
			write * (pricing.cacheWritePerMillion ?? pricing.inputPerMillion) +
			(usage.outputTokens ?? 0) * pricing.outputPerMillion) /
		1_000_000
	);
}

export function formatCostUsd(usd: number | null): string {
	if (usd === null || !Number.isFinite(usd)) return '';
	if (usd === 0) return '$0.00';
	if (usd < 0.0001) return '<$0.0001';
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(3)}`;
}
