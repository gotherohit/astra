import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';

import { loadConfig } from '../config/config.js';
import { loadRegistry, getBundledRegistry } from '../config/registry.js';
import { resolveApiKey } from '../config/credentials/index.js';
import { supportsReasoningEffort, type SdkAdapter } from './effort.js';

// we would want to throw an custom error if config is not set before using agent

export class NotConfiguredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NotConfiguredError";
	}
}

export interface ActiveModel {
	model: LanguageModel;
	providerId: string;
	modelId: string;
	sdkAdapter: SdkAdapter;
}

export async function buildActiveModel(): Promise<ActiveModel> {
	const config = loadConfig();
	if(config.activeProvider === null) {
		throw new NotConfiguredError('No active provider. Run /config to set one up.');
	}
	const providerId = config.activeProvider;
	const pc = config.providers[providerId];
	if(pc === undefined) {
		throw new NotConfiguredError(`Provider "${providerId}" is active but has no saved config.`);
	}

	const modelId = pc.selectedModel.trim();
	if (modelId === '') {
		throw new NotConfiguredError(`No model selected for "${providerId}". Run /model or /config.`);
	}
	const registry = await loadRegistry();
	const info = registry.providers[providerId];
	if(info === undefined) {
		throw new NotConfiguredError(`Provider "${providerId} not in registry"`);
	}

	const apiKey = await resolveApiKey(providerId, registry, config);
	if(info.requiresApiKey && (apiKey===null || apiKey==='')) {
		throw new NotConfiguredError(`No Api key found for "${providerId}". Run /config.`);
	}

	let model: LanguageModel;
	
	switch (info.sdkAdapter){

	case 'openai' : {
		const openai = createOpenAI({apiKey: apiKey ?? ''});
		model = openai(modelId);
		break;
	}
	case 'anthropic' : {
		const anthropic = createAnthropic({apiKey: apiKey ?? ''});
		model = anthropic(modelId);
		break;
	}
	case 'openai-compatible': {
		const compat = createOpenAICompatible({
			name: providerId,
			baseURL: info.baseUrl ?? '',
			apiKey: apiKey ?? '',
		});
		model = compat(modelId);
		break;
	}
	case 'google': {
		const google = createGoogleGenerativeAI({ apiKey: apiKey ?? '' });
		model = google(modelId);
		break;
	}
    default: {
      const _exhaustive: never = info.sdkAdapter;
      throw new Error(`Unknown sdkAdapter: ${String(_exhaustive)}`);
    }

	}
	return { model, providerId, modelId, sdkAdapter: info.sdkAdapter };
}

export interface ActiveModelSummary {
	providerId: string | null;
	modelId: string | null;
	supportsEffort: boolean;
}

export function getActiveModelSummary(): ActiveModelSummary {
	const config = loadConfig();
	if (config.activeProvider === null) {
		return { providerId: null, modelId: null, supportsEffort: false };
	}
	const pc = config.providers[config.activeProvider];
	const bundled = getBundledRegistry();
	const info = bundled.providers[config.activeProvider];
	return {
		providerId: config.activeProvider,
		modelId: pc?.selectedModel || null,
		supportsEffort: info !== undefined ? supportsReasoningEffort(info.sdkAdapter) : false,
	};
}
