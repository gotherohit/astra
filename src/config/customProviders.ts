import { normalizeBaseUrl, slugifyProviderId } from './baseUrl.js';
import {
	CustomProviderSchema,
	loadConfig,
	saveConfig,
	type CustomApi,
	type CustomProvider,
} from './config.js';
import { getCredentialStore } from './credentials/index.js';
import { discoverModels, getBundledRegistry, type ModelDiscovery } from './registry.js';

/** Add/edit/test/remove for user-defined endpoints. Used by the CLI wizard and Web Studio. */

export interface CustomProviderInput {
	/** Set when editing; keeps the ID (and stored key) stable across renames. */
	id?: string;
	name: string;
	baseUrl: string;
	api: CustomApi;
	requiresApiKey: boolean;
	envVar?: string;
	apiKey?: string;
	/** Comma- or newline-separated IDs, optionally "id:contextTokens" (e.g. "my-model:128000"). */
	models?: string;
	headers?: Record<string, string>;
}

export const CUSTOM_API_LABELS: Record<CustomApi, string> = {
	openai: 'OpenAI Chat Completions (most common)',
	'openai-responses': 'OpenAI Responses',
	anthropic: 'Anthropic Messages',
};

const adapterFor = (api: CustomApi) =>
	api === 'anthropic' ? 'anthropic' : api === 'openai-responses' ? 'openai' : 'openai-compatible';

/** "a, b:128000" -> [{id:'a'},{id:'b',context:128000}]. Ollama-style tags ("qwen3:8b") stay intact. */
export function parseModelList(raw: string): CustomProvider['models'] {
	const seen = new Set<string>();
	const models: CustomProvider['models'] = [];
	for (const entry of raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)) {
		const match = /^(.+):(\d{4,})$/.exec(entry);
		const id = match?.[1] ?? entry;
		if (seen.has(id)) continue;
		seen.add(id);
		models.push({ id, ...(match ? { context: Number(match[2]) } : {}) });
	}
	return models;
}

export function formatModelList(models: CustomProvider['models']): string {
	return models.map((m) => (m.context ? `${m.id}:${m.context}` : m.id)).join(', ');
}

export async function testCustomProvider(input: CustomProviderInput): Promise<ModelDiscovery> {
	const adapter = adapterFor(input.api);
	const url = normalizeBaseUrl(input.baseUrl, adapter);
	if (!url.ok) return { ok: false, models: [], error: url.error };
	const stored = input.id ? await getCredentialStore(input.id).get(input.id) : null;
	const savedUrl = input.id ? loadConfig().customProviders?.[input.id]?.baseUrl : undefined;
	// Reuse a saved key only for the address it was saved for.
	const reusable = savedUrl === url.url ? stored : null;
	const key = input.apiKey?.trim() || (input.envVar ? process.env[input.envVar] : undefined) || reusable;
	return discoverModels({ sdkAdapter: adapter, baseUrl: url.url, headers: input.headers }, key);
}

export type SaveProviderResult = { ok: true; id: string; note?: string } | { ok: false; error: string };

export async function saveCustomProvider(input: CustomProviderInput): Promise<SaveProviderResult> {
	const name = input.name.trim();
	if (name === '') return { ok: false, error: 'Give the provider a name.' };
	const id = input.id ?? slugifyProviderId(name);
	if (id === '') return { ok: false, error: 'The name needs at least one letter or digit.' };
	if (getBundledRegistry().providers[id]) {
		return { ok: false, error: `"${id}" is a built-in provider. Pick another name, or set its Base URL in /config.` };
	}
	const config = loadConfig();
	const previous = config.customProviders?.[id];
	if (!input.id && previous) return { ok: false, error: `A provider named "${id}" already exists.` };

	const url = normalizeBaseUrl(input.baseUrl, adapterFor(input.api));
	if (!url.ok) return { ok: false, error: url.error };
	const envVar = input.envVar?.trim() ?? '';
	if (envVar !== '' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) {
		return { ok: false, error: `"${envVar}" is not a valid environment variable name.` };
	}

	const store = getCredentialStore(id, config);
	const apiKey = input.apiKey?.trim() ?? '';
	const hostChanged = previous !== undefined && new URL(previous.baseUrl).host !== new URL(url.url).host;
	const hasStoredKey = previous !== undefined && !hostChanged && (await store.get(id)) !== null;
	if (input.requiresApiKey && apiKey === '' && envVar === '' && !hasStoredKey) {
		return {
			ok: false,
			error: hostChanged
				? 'The host changed, so enter the API key again. Astra will not send the old key to a new host.'
				: 'Enter an API key or the name of an environment variable that holds it.',
		};
	}
	if (hostChanged) await store.delete(id);
	if (apiKey !== '') await store.set(id, apiKey);

	const headers = input.headers ?? previous?.headers;
	config.customProviders = {
		...config.customProviders,
		[id]: CustomProviderSchema.parse({
			name,
			baseUrl: url.url,
			api: input.api,
			requiresApiKey: input.requiresApiKey,
			envVar,
			...(headers ? { headers } : {}),
			models: input.models === undefined ? (previous?.models ?? []) : parseModelList(input.models),
		}),
	};
	saveConfig(config);
	return { ok: true, id, ...(url.note ? { note: url.note } : {}) };
}

export async function removeCustomProvider(id: string): Promise<boolean> {
	const config = loadConfig();
	if (!config.customProviders?.[id]) return false;
	await getCredentialStore(id, config).delete(id);
	delete config.customProviders[id];
	delete config.providers[id];
	config.recentModels = (config.recentModels ?? []).filter((r) => !r.startsWith(`${id}/`));
	if (config.activeProvider === id) config.activeProvider = null;
	saveConfig(config);
	return true;
}
