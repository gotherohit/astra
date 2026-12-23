import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';

import { getReasoningEffort, loadConfig, type ReasoningEffort } from '../config/config.js';
import { getEffectiveRegistry, getModelMeta, loadRegistry } from '../config/registry.js';
import type { ModelMeta } from '../config/catalog.js';
import { resolveModelRef } from '../config/models.js';
import { resolveApiKey } from '../config/credentials/index.js';
import { isValidVertexLocation, resolveVertexSettings } from '../config/vertex.js';
import { buildProviderOptions, supportsReasoningEffort, type SdkAdapter } from './effort.js';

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
	meta?: ModelMeta;
	/** Tokens the model can hold; a safe default when unknown. */
	contextWindow: number;
	/** Set only when the adapter would otherwise pick a cap that is too low. */
	maxOutputTokens?: number;
	/** Whether Astra must mark cache breakpoints itself (Anthropic-format APIs). */
	cacheBreakpoints: boolean;
	custom: boolean;
}

export const DEFAULT_CONTEXT_WINDOW = 128_000;
const MAX_OUTPUT_TOKENS = 32_000;
const UNKNOWN_MODEL_OUTPUT_TOKENS = 8_192;

type ChatBody = Record<string, unknown> & { messages?: Array<Record<string, unknown>> };

/**
 * DeepSeek (and GLM with preserved thinking) reject or degrade follow-ups when an
 * earlier assistant message has no `reasoning_content`. Astra replays the original
 * reasoning; this fills in the field for messages that never had any, such as
 * compaction summaries or turns answered by a different model.
 */
export function ensureReasoningContent(body: ChatBody): ChatBody {
	return {
		...body,
		messages: body.messages?.map((m) =>
			m.role === 'assistant' && typeof m.reasoning_content !== 'string'
				? { ...m, reasoning_content: '' }
				: m,
		),
	};
}

/** Per-provider request fixes for OpenAI-format endpoints. */
function getRequestTransform(providerId: string, modelId: string): ((body: ChatBody) => ChatBody) | undefined {
	if (providerId === 'deepseek') return ensureReasoningContent;
	if (providerId === 'openrouter' && /^~?anthropic\//.test(modelId)) {
		// OpenRouter's automatic mode: one top-level marker that moves with the conversation.
		return (body) => ({ ...body, cache_control: { type: 'ephemeral' } });
	}
	return undefined;
}

export interface BuildModelOptions {
	/** "provider/model" to use for this run only, without changing the saved selection. */
	modelRef?: string;
}

export async function buildActiveModel(options: BuildModelOptions = {}): Promise<ActiveModel> {
	const config = loadConfig();
	const registry = await loadRegistry();
	if (options.modelRef) {
		const resolved = await resolveModelRef(options.modelRef, { config, registry });
		if (!resolved.ok) throw new NotConfiguredError(resolved.error);
		// In-memory only: `config` is never written back here.
		config.activeProvider = resolved.providerId;
		const previous = config.providers[resolved.providerId];
		config.providers[resolved.providerId] = {
			authSelected: 'apiKey',
			credentialStorage: config.keyStorage ?? 'plain',
			extraAuthConfig: {},
			...previous,
			selectedModel: resolved.modelId,
		};
	}
	if(config.activeProvider === null) {
		throw new NotConfiguredError('No active provider. Run /config to set one up.');
	}
	const providerId = config.activeProvider;
	const pc = config.providers[providerId];
	if(pc === undefined) {
		throw new NotConfiguredError(`Provider "${providerId}" is active but has no saved config. Run /config.`);
	}

	const modelId = pc.selectedModel.trim();
	if (modelId === '') {
		throw new NotConfiguredError(`No model selected for "${providerId}". Run /model or /config.`);
	}
	const info = registry.providers[providerId];
	if(info === undefined) {
		throw new NotConfiguredError(`Provider "${providerId}" is not available. Run /config to pick another.`);
	}

	const apiKey = await resolveApiKey(providerId, registry, config);
	if(info.requiresApiKey && (apiKey===null || apiKey==='')) {
		throw new NotConfiguredError(`No Api key found for "${providerId}". Run /config.`);
	}

	let model: LanguageModel;
	let effectiveAdapter: SdkAdapter = info.sdkAdapter;

	switch (info.sdkAdapter) {
		case 'openai': {
			const openai = createOpenAI({
				apiKey: apiKey ?? '',
				...(info.baseUrl ? { baseURL: info.baseUrl } : {}),
				...(info.headers ? { headers: info.headers } : {}),
			});
			model = openai(modelId);
			break;
		}
		case 'anthropic': {
			const anthropic = createAnthropic({
				apiKey: apiKey ?? '',
				...(info.baseUrl ? { baseURL: info.baseUrl } : {}),
				...(info.headers ? { headers: info.headers } : {}),
			});
			model = anthropic(modelId);
			break;
		}
		case 'openai-compatible': {
			const transformRequestBody = getRequestTransform(providerId, modelId);
			const compat = createOpenAICompatible({
				name: providerId,
				baseURL: info.baseUrl ?? '',
				...(apiKey ? { apiKey } : {}),
				...(info.headers ? { headers: info.headers } : {}),
				includeUsage: true,
				...(transformRequestBody ? { transformRequestBody } : {}),
			});
			model = compat(modelId);
			break;
		}
		case 'google': {
			const google = createGoogleGenerativeAI({
				apiKey: apiKey ?? '',
				...(info.baseUrl ? { baseURL: info.baseUrl } : {}),
			});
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
	const meta = getModelMeta(providerId, modelId, info);
	const isAnthropicFormat = effectiveAdapter === 'anthropic';
	return {
		model,
		providerId,
		modelId,
		sdkAdapter: effectiveAdapter,
		meta,
		contextWindow: meta?.context ?? DEFAULT_CONTEXT_WINDOW,
		// The Anthropic SDK caps models it does not recognise at 4096 tokens, which cuts off file writes.
		...(isAnthropicFormat
			? { maxOutputTokens: Math.min(meta?.output ?? UNKNOWN_MODEL_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS) }
			: {}),
		cacheBreakpoints: isAnthropicFormat,
		custom: info.custom === true,
	};
}

export interface ActiveModelSummary {
	providerId: string | null;
	modelId: string | null;
	supportsEffort: boolean;
	contextWindow?: number;
	vertexProject?: string | null;
	vertexLocation?: string | null;
}

export function getActiveModelSummary(): ActiveModelSummary {
	const config = loadConfig();
	if (config.activeProvider === null) {
		return { providerId: null, modelId: null, supportsEffort: false };
	}
	const pc = config.providers[config.activeProvider];
	const info = getEffectiveRegistry(config).providers[config.activeProvider];
	const meta = pc?.selectedModel
		? getModelMeta(config.activeProvider, pc.selectedModel, info)
		: undefined;
	const isVertex = info?.sdkAdapter === 'google-vertex';
	const vertexCfg = isVertex ? resolveVertexSettings(pc?.extraAuthConfig) : null;
	return {
		providerId: config.activeProvider,
		modelId: pc?.selectedModel || null,
		supportsEffort: info !== undefined ? supportsReasoningEffort(info.sdkAdapter, { meta, custom: info.custom }) : false,
		contextWindow: meta?.context ?? DEFAULT_CONTEXT_WINDOW,
		...(isVertex && vertexCfg
			? {
					vertexProject: vertexCfg.project,
					vertexLocation: vertexCfg.location,
				}
			: {}),
	};
}

/** Everything a run needs to know about the active model, shared by the TUI, Web and headless mode. */
export function getRunSettings(active: ActiveModel, effort: ReasoningEffort = getReasoningEffort()) {
	const config = loadConfig();
	return {
		model: active.model,
		modelRef: `${active.providerId}/${active.modelId}`,
		// OpenAI reasoning is stored on their servers by ID and expires, so replay without it.
		portableReplay: active.sdkAdapter === 'openai',
		contextWindow: active.contextWindow,
		maxOutputTokens: active.maxOutputTokens,
		cacheBreakpoints: active.cacheBreakpoints,
		providerOptions: buildProviderOptions(active.sdkAdapter, effort, {
			meta: active.meta,
			custom: active.custom,
		}).providerOptions,
		maxSteps: config.maxSteps,
		sandbox: config.sandbox,
	};
}
