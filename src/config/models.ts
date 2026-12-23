import { normalizeBaseUrl } from './baseUrl.js';
import { describeModelMeta } from './catalog.js';
import { DEFAULT_VERTEX_LOCATION, isValidVertexLocation } from './vertex.js';
import { activateModel, loadConfig, type AstraConfig } from './config.js';
import { getCredentialStore } from './credentials/index.js';
import {
	discoverModels,
	getModelMeta,
	listProviderModels,
	loadRegistry,
	type ProviderInfo,
	type Registry,
} from './registry.js';

/**
 * Model selection shared by the CLI picker, `/model`, `--model` and Web Studio,
 * so every surface offers the same models and resolves names the same way.
 */

export interface ModelChoice {
	/** "provider/model", the form accepted by /model and --model. */
	ref: string;
	providerId: string;
	providerName: string;
	modelId: string;
	detail: string;
	active: boolean;
	recent: boolean;
}

export async function isProviderConnected(
	providerId: string,
	info: ProviderInfo,
	config: AstraConfig,
): Promise<boolean> {
	if (!info.requiresApiKey) return info.custom === true || config.providers[providerId] !== undefined;
	if (info.envVar !== '' && process.env[info.envVar]) return true;
	return (await getCredentialStore(providerId, config).get(providerId)) !== null;
}

/** Providers whose model list only the server itself knows. */
function needsDiscovery(info: ProviderInfo): boolean {
	return info.custom === true || (info.sdkAdapter === 'openai-compatible' && !info.requiresApiKey);
}

export async function listModelChoices(
	options: { registry?: Registry; config?: AstraConfig } = {},
): Promise<ModelChoice[]> {
	const config = options.config ?? loadConfig();
	const registry = options.registry ?? (await loadRegistry());
	const recents = config.recentModels ?? [];
	const activeRef = config.activeProvider
		? `${config.activeProvider}/${config.providers[config.activeProvider]?.selectedModel ?? ''}`
		: '';

	const groups = await Promise.all(
		Object.entries(registry.providers).map(async ([pid, info]): Promise<ModelChoice[]> => {
			if (!(await isProviderConnected(pid, info, config))) return [];
			const pc = config.providers[pid];
			let discovered: string[] = [];
			if (needsDiscovery(info)) {
				const key = await getProviderKey(pid, info, config);
				discovered = (await discoverModels(info, key, 2500)).models;
			}
			const isLocal = pid === 'ollama';
			const ids = listProviderModels(pid, info, pc, discovered);
			if (pc?.selectedModel && !ids.includes(pc.selectedModel)) ids.unshift(pc.selectedModel);
			return ids.map((modelId) => {
				const ref = `${pid}/${modelId}`;
				return {
					ref,
					providerId: pid,
					providerName: info.name,
					modelId,
					detail: describeModelMeta(getModelMeta(pid, modelId, info), isLocal),
					active: ref === activeRef,
					recent: recents.includes(ref),
				};
			});
		}),
	);

	const all = groups.flat();
	const rank = (c: ModelChoice) => (c.recent ? recents.indexOf(c.ref) : Number.MAX_SAFE_INTEGER);
	// Stable sort: recents first, everything else keeps its provider grouping.
	return all.sort((a, b) => rank(a) - rank(b));
}

export async function getProviderKey(
	providerId: string,
	info: ProviderInfo,
	config: AstraConfig,
): Promise<string | null> {
	if (info.envVar !== '' && process.env[info.envVar]) return process.env[info.envVar] ?? null;
	return getCredentialStore(providerId, config).get(providerId);
}

/** Every space-separated word must appear somewhere in the provider or model name. */
export function filterModelChoices(choices: readonly ModelChoice[], query: string): ModelChoice[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [...choices];
	return choices.filter((c) => {
		const haystack = `${c.ref} ${c.providerName} ${c.detail}`.toLowerCase();
		return words.every((w) => haystack.includes(w));
	});
}

export type ModelResolution =
	| { ok: true; providerId: string; modelId: string; isKnown: boolean }
	| { ok: false; error: string };

/**
 * Resolves "provider/model" or a bare model ID.
 *
 * OpenRouter-style IDs contain slashes themselves ("anthropic/claude-sonnet-5-5"),
 * so an ID the active provider already lists wins over reading the prefix as a provider.
 */
export async function resolveModelRef(
	input: string,
	options: { registry?: Registry; config?: AstraConfig } = {},
): Promise<ModelResolution> {
	const ref = input.trim();
	if (ref === '') return { ok: false, error: 'Model ID cannot be empty.' };
	const config = options.config ?? loadConfig();
	const registry = options.registry ?? (await loadRegistry());
	const active = config.activeProvider;

	const knows = (pid: string, modelId: string): boolean => {
		const info = registry.providers[pid];
		return info !== undefined && listProviderModels(pid, info, config.providers[pid]).includes(modelId);
	};

	if (active && knows(active, ref)) {
		return { ok: true, providerId: active, modelId: ref, isKnown: true };
	}

	const slash = ref.indexOf('/');
	const prefix = slash > 0 ? ref.slice(0, slash) : '';
	const named = prefix !== '' ? registry.providers[prefix] : undefined;
	if (named) {
		const modelId = ref.slice(slash + 1);
		if (modelId === '') return { ok: false, error: `Add a model ID after "${prefix}/".` };
		if (await isProviderConnected(prefix, named, config)) {
			return { ok: true, providerId: prefix, modelId, isKnown: knows(prefix, modelId) };
		}
		// OpenRouter users may be typing a brand-new "vendor/model" ID.
		if (active !== 'openrouter') {
			const hint = named.envVar ? ` or set ${named.envVar}` : '';
			return { ok: false, error: `${named.name} is not connected yet. Run /config to add it${hint}.` };
		}
	}

	if (prefix === '') {
		for (const [pid, info] of Object.entries(registry.providers)) {
			if (pid !== active && knows(pid, ref) && (await isProviderConnected(pid, info, config))) {
				return { ok: true, providerId: pid, modelId: ref, isKnown: true };
			}
		}
	}
	if (!active) return { ok: false, error: 'No active provider. Run /config first.' };
	return { ok: true, providerId: active, modelId: ref, isKnown: false };
}

export interface ProviderSelection {
	providerId: string;
	modelId: string;
	saveAsCustom?: boolean;
	/** New key to store; empty keeps whatever is there. */
	apiKey?: string;
	/** Endpoint override for a built-in provider; empty restores the default. */
	baseUrl?: string;
	vertexProject?: string;
	vertexLocation?: string;
}

/** Validates and saves the provider form (CLI /config and Web Settings). */
export async function saveProviderSelection(
	input: ProviderSelection,
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
	const fail = (error: string) => ({ ok: false as const, error });
	const { providerId } = input;
	const info = (await loadRegistry()).providers[providerId];
	if (!info) return fail(`Unknown provider "${providerId}".`);
	const modelId = input.modelId.trim();
	if (modelId === '') return fail('Model ID cannot be empty.');

	if (info.sdkAdapter === 'google-vertex') {
		const project = input.vertexProject?.trim() ?? '';
		const location = input.vertexLocation?.trim() || DEFAULT_VERTEX_LOCATION;
		if (project === '') return fail('GCP Project ID is required for Vertex AI.');
		if (!isValidVertexLocation(location)) {
			return fail(`Invalid GCP location "${location}". Examples: global, us-central1.`);
		}
		activateModel(providerId, modelId, {
			saveAsCustom: input.saveAsCustom,
			authSelected: 'adc',
			extraAuthConfig: { project, location },
		});
		return { ok: true, message: `Active model: ${providerId}/${modelId} (GCP project ${project}, ${location}).` };
	}

	let baseUrl: string | undefined;
	if (input.baseUrl !== undefined && !info.custom) {
		baseUrl = '';
		if (input.baseUrl.trim() !== '') {
			const url = normalizeBaseUrl(input.baseUrl, info.sdkAdapter);
			if (!url.ok) return fail(url.error);
			baseUrl = url.url;
		}
	}
	const config = loadConfig();
	const apiKey = input.apiKey?.trim() ?? '';
	if (info.requiresApiKey && apiKey === '' && !(await isProviderConnected(providerId, info, config))) {
		return fail(`Enter an API key for ${info.name}${info.envVar ? ` or set ${info.envVar}` : ''}.`);
	}
	if (apiKey !== '') await getCredentialStore(providerId, config).set(providerId, apiKey);
	activateModel(providerId, modelId, { saveAsCustom: input.saveAsCustom, baseUrl });
	return {
		ok: true,
		message: `Active model: ${providerId}/${modelId}${baseUrl ? ` via ${baseUrl}` : ''}.`,
	};
}

/** Resolves and activates a model; returns the message both UIs show. */
export async function switchModel(input: string): Promise<{ ok: boolean; message: string }> {
	const res = await resolveModelRef(input);
	if (!res.ok) return { ok: false, message: res.error };
	activateModel(res.providerId, res.modelId, { saveAsCustom: !res.isKnown });
	const note = res.isKnown ? '' : ' It is not in the known list, so check the ID if the first message fails.';
	return { ok: true, message: `Switched to "${res.providerId}/${res.modelId}".${note}` };
}
