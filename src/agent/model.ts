import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';

import { loadConfig } from '../config/config.js';
import { loadRegistry, getBundledRegistry } from '../config/registry.js';
import { resolveApiKey } from '../config/credentials/index.js';
import { isValidVertexLocation, resolveVertexSettings } from '../config/vertex.js';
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
	let effectiveAdapter: SdkAdapter = info.sdkAdapter;

	switch (info.sdkAdapter) {
		case 'openai': {
			const openai = createOpenAI({ apiKey: apiKey ?? '' });
			model = openai(modelId);
			break;
		}
		case 'anthropic': {
			const anthropic = createAnthropic({ apiKey: apiKey ?? '' });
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
		case 'google-vertex': {
			const vertexCfg = resolveVertexSettings(pc.extraAuthConfig);
			if (vertexCfg.adc.missingEnvPath) {
				throw new NotConfiguredError(
					`GOOGLE_APPLICATION_CREDENTIALS points to a missing file: "${vertexCfg.adc.missingEnvPath}".\n` +
						`Fix that env var or run "gcloud auth application-default login".`,
				);
			}
			if (!vertexCfg.project) {
				throw new NotConfiguredError(
					'Google Vertex AI requires a GCP Project ID.\n' +
						'Run /config to enter your project ID, or set GOOGLE_VERTEX_PROJECT / GOOGLE_CLOUD_PROJECT.',
				);
			}
			if (!isValidVertexLocation(vertexCfg.location)) {
				throw new NotConfiguredError(
					`Invalid Google Vertex location "${vertexCfg.location}". Expected a GCP region (e.g. global, us-central1, europe-west4, asia-south1). Run /config to fix it.`,
				);
			}
			if (modelId.toLowerCase().startsWith('claude-')) {
				const vertexAnthropic = createVertexAnthropic({
					project: vertexCfg.project,
					location: vertexCfg.location,
				});
				model = vertexAnthropic(modelId);
				effectiveAdapter = 'anthropic';
			} else {
				const vertex = createVertex({
					project: vertexCfg.project,
					location: vertexCfg.location,
				});
				model = vertex(modelId);
			}
			break;
		}
		default: {
			const _exhaustive: never = info.sdkAdapter;
			throw new Error(`Unknown sdkAdapter: ${String(_exhaustive)}`);
		}
	}
	return { model, providerId, modelId, sdkAdapter: effectiveAdapter };
}

export interface ActiveModelSummary {
	providerId: string | null;
	modelId: string | null;
	supportsEffort: boolean;
	vertexProject?: string | null;
	vertexLocation?: string | null;
}

export function getActiveModelSummary(): ActiveModelSummary {
	const config = loadConfig();
	if (config.activeProvider === null) {
		return { providerId: null, modelId: null, supportsEffort: false };
	}
	const pc = config.providers[config.activeProvider];
	const bundled = getBundledRegistry();
	const info = bundled.providers[config.activeProvider];
	const isVertex = info?.sdkAdapter === 'google-vertex';
	const vertexCfg = isVertex ? resolveVertexSettings(pc?.extraAuthConfig) : null;
	return {
		providerId: config.activeProvider,
		modelId: pc?.selectedModel || null,
		supportsEffort: info !== undefined ? supportsReasoningEffort(info.sdkAdapter) : false,
		...(isVertex && vertexCfg
			? {
					vertexProject: vertexCfg.project,
					vertexLocation: vertexCfg.location,
				}
			: {}),
	};
}
