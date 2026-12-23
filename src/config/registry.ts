// Zod gives us runtime validation 
import {z} from 'zod';
import { readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type AstraConfig, type CustomProvider, type ProviderConfig } from './config.js';
import { getCatalogModels, type ModelMeta } from './catalog.js';
import { normalizeBaseUrl } from './baseUrl.js';

// we can import data like json to a variable as well
import bundledJson from './providers.bundled.json' with {type: 'json'}; 

// --------schemas--------

// AuthMethod schema in json
// z.enum restricts string to exactly one of the value
// same idea a typescript union but checked at runtime
const AuthMethodSchema = z.enum(['apiKey','oauth', 'credentialsFile', 'adc']);

// provider schema in json. Providers is a object containing multiple provider schema value with dynamic string key for new providers
// .refine method in zod let's us write custom validation logic like involving multiple fields that native field level validation cannot provide
// .refine taken 2 thing a function that returns true or flase and second error info object with message key which is used if function returns false

const ProviderSchema = z.object({

	name: z.string(),
	// authSupported: ["api key","Oauth", "credentials"] -> provider can support any combination of auth method
	// z.array(X) = an array whose every element belongs to X
	authSupported: z.array(AuthMethodSchema),
	// z.record(k, v) = an object with any number of keys of type k, each value is type v. z.unknown() = any value
	authConfig: z.record(z.string(), z.unknown()),
	sdkAdapter: z.enum(['openai', 'anthropic', 'google', 'google-vertex', 'openai-compatible']),
	baseUrl: z.url().optional(),
	models: z.array(z.string()),
	envVar: z.string(),
	requiresApiKey: z.boolean(),
	addnProviderConfig: z.record(z.string(), z.unknown()),
}).refine((p) => p.sdkAdapter !== 'openai-compatible' || p.baseUrl !== undefined, { "message" : 'openai-compatible providers must define baseUrl'}, 
	 );


// whole registery file

const RegistrySchema = z.object({
	schemaVersion: z.literal(1),
	updatedAt: z.string(),
	providers: z.record(z.string(), ProviderSchema),
});

// cached schema
const CacheSchema = z.object({
	fetchedAt: z.string(),// ISO date string eg: "2026-06-11T09:30:00.000Z"
	registry: RegistrySchema,
});

// Note we need not define explicit type for zoda schema as TypeScript is intelligent enough to infer it

// Types derived from schema to be used
// typeof in typescript returns the type of the runtime object, here when we do typeof ProviderSchema, it return complex zod object with methods like parse, safeParese, refine etc... all additional zod nonsense associate with zod class rather than just data type. for this zod provide a generic utility called z.infer to filter only data type out of it for us

export type ProviderInfo = z.infer<typeof ProviderSchema> & {
	/** True for providers the user added in ~/.astra/config.json. */
	custom?: boolean;
	headers?: Record<string, string>;
	modelMeta?: Record<string, ModelMeta>;
};
export type Registry = Omit<z.infer<typeof RegistrySchema>, 'providers'> & {
	providers: Record<string, ProviderInfo>;
};

// ---Defining constants--
const REGISTRY_URL = 'https://raw.githubusercontent.com/gotherohit/astra/main/src/config/providers.bundled.json';
const CONFIG_DIR = join(homedir(),'.astra');
const  CACHE_FILE = join(CONFIG_DIR,'registry-cache.json');

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// any baseUrl outside the below allowed lsit in registery is not allowed
const ALLOWED_HOSTS = [
'api.openai.com',
'api.anthropic.com',
'api.deepseek.com',
'api.z.ai',
'api.minimax.io',
'openrouter.ai',
'huggingface.co',
'api.groq.com',
'api.mistral.ai',
'api.x.ai',
'generativelanguage.googleapis.com',
'localhost',
'127.0.0.1',
];

// below is to make sure we are shipping right bundled schema in line with the maintained one
const BUNDLED: Registry = RegistrySchema.parse(bundledJson);

export function getBundledRegistry(): Registry {
	return BUNDLED;
}

// few helpers function

// throws error if base url is outside allowed list

function validateBaseUrls(registry: Registry): void {
	// object.values return value of the object as an array
	// for of iterate over the value of array not index
	for(const provider of Object.values(registry.providers)) {
		if(provider.baseUrl === undefined) continue;

		const host = new URL(provider.baseUrl).hostname;
		if(!ALLOWED_HOSTS.includes(host)) {

			throw new Error(`Registry rejected: baseUrl host "${host}" is not in allowlist`,);
		}
	}
	
}

// Below function read the cache and gives cache and its age, if cache is corrupt or not correct shape return null
// Typescript forces to handle null case

function readCache(): { registry: Registry; ageMs: number}  | null {
	
	try {

		const raw = readFileSync(CACHE_FILE, 'utf-8');
		// we validate with zod so that nothing unwanted enters app. z.parse return JS object not zod object
		const cache = CacheSchema.parse(JSON.parse(raw));
		// new Date(iso).getTime() -> ms since 1970
		const ageMs = Date.now() - new Date(cache.fetchedAt).getTime();
		// The cache is a file on disk, so it gets the same host check as a download.
		validateBaseUrls(cache.registry);
		if (ageMs < 0) return null;

		return { registry: cache.registry, ageMs };
	} catch {
		// File missing, unreadable, invalid JSON, or wrong shape —
		return null;
	}
}

function writeCache(registry: Registry): void {
	// create ~/.astra if doenot exist, if exisit no error
	mkdirSync(CONFIG_DIR, {recursive: true});
	writeFileSync(CACHE_FILE, JSON.stringify({fetchedAt: new Date().toISOString(), registry}, null, 2), 'utf-8',);
}

// fetch and fully validate remote registry

async function fetchRemote(): Promise<Registry> {

	// Node has built in fetch
	// we can use AbortSignal.timeout(5000) to send signal to abort fetch after 5 sec to avoid hung startup
	const response = await fetch(REGISTRY_URL, {signal: AbortSignal.timeout(5000) });

	// fetch does not throw any http error like 404 - only network failure
	// response.ok is only true for staus code 200 - 299
	
	if(!response.ok) {
	throw new Error(`Registry fetch failed with: HTTP ${response.status}`);
	}

	const data = await response.json();

	const registry = RegistrySchema.parse(data);
	
	validateBaseUrls(registry)

	return registry;
}

function isNewerThan(candidate: Registry, baseline: Registry): boolean {
	const candidateTs = Date.parse(candidate.updatedAt);
	const baselineTs = Date.parse(baseline.updatedAt);
	if (Number.isNaN(candidateTs) || Number.isNaN(baselineTs)) return false;
	return candidateTs > baselineTs;
}

// -------- The public loader ---------------

async function loadBaseRegistry(): Promise<Registry> {
	const cached = readCache();

	// Only trust cache if it is within TTL AND at least as fresh as the installed bundled registry
	if (
		cached !== null &&
		cached.ageMs < CACHE_TTL_MS &&
		!isNewerThan(BUNDLED, cached.registry)
	) {
		return cached.registry;
	}

	try {
		const remote = await fetchRemote();
		if (isNewerThan(BUNDLED, remote)) {
			writeCache(BUNDLED);
			return BUNDLED;
		}
		writeCache(remote);
		return remote;
	} catch {
		if (cached !== null && !isNewerThan(BUNDLED, cached.registry)) {
			return cached.registry;
		}
	}

	return BUNDLED;
}

const ADAPTER_BY_API = {
	openai: 'openai-compatible',
	'openai-responses': 'openai',
	anthropic: 'anthropic',
} as const satisfies Record<CustomProvider['api'], ProviderInfo['sdkAdapter']>;

/**
 * Adds user-defined providers and base-URL overrides on top of the built-in list.
 * These come only from the user's own ~/.astra/config.json, never from a project
 * folder or a download, because a base URL decides where the API key is sent.
 */
export function mergeUserProviders(base: Registry, config: AstraConfig): Registry {
	const providers: Record<string, ProviderInfo> = {};
	for (const [id, info] of Object.entries(base.providers)) {
		const override = config.providers[id]?.baseUrl;
		const url = override ? normalizeBaseUrl(override, info.sdkAdapter) : null;
		providers[id] = url?.ok ? { ...info, baseUrl: url.url } : info;
	}
	for (const [id, custom] of Object.entries(config.customProviders ?? {})) {
		if (base.providers[id]) continue; // built-in IDs cannot be shadowed
		const adapter = ADAPTER_BY_API[custom.api];
		const url = normalizeBaseUrl(custom.baseUrl, adapter);
		if (!url.ok) continue;
		providers[id] = {
			name: custom.name,
			authSupported: ['apiKey'],
			authConfig: {},
			sdkAdapter: adapter,
			baseUrl: url.url,
			models: custom.models.map((m) => m.id),
			envVar: custom.envVar,
			requiresApiKey: custom.requiresApiKey,
			addnProviderConfig: {},
			custom: true,
			...(custom.headers ? { headers: custom.headers } : {}),
			modelMeta: Object.fromEntries(custom.models.map(({ id: modelId, ...meta }) => [modelId, meta])),
		};
	}
	return { ...base, providers };
}

export async function loadRegistry(): Promise<Registry> {
	return mergeUserProviders(await loadBaseRegistry(), loadConfig());
}

/** Synchronous view (cache or bundled) for render paths that cannot await. */
export function getEffectiveRegistry(config: AstraConfig = loadConfig()): Registry {
	const cached = readCache();
	const base = cached !== null && !isNewerThan(BUNDLED, cached.registry) ? cached.registry : BUNDLED;
	return mergeUserProviders(base, config);
}

export function getModelMeta(
	providerId: string,
	modelId: string,
	info?: ProviderInfo,
): ModelMeta | undefined {
	return info?.modelMeta?.[modelId] ?? getCatalogModels(providerId)[modelId];
}

/** Curated defaults first, then the user's own IDs, then the catalog (newest first). */
export function listProviderModels(
	providerId: string,
	info: ProviderInfo,
	pc?: ProviderConfig,
	discovered: string[] = [],
): string[] {
	const catalog = Object.entries(getCatalogModels(providerId))
		.filter(([, meta]) => !meta.deprecated)
		.sort((a, b) => (b[1].released ?? '').localeCompare(a[1].released ?? ''))
		.map(([id]) => id);
	return [
		...new Set([...info.models, ...(pc?.customModels ?? []), ...discovered, ...catalog]),
	].filter((m) => m !== '');
}

const ModelsResponseSchema = z.object({
	data: z.array(z.object({ id: z.string() })),
});

export interface ModelDiscovery {
	ok: boolean;
	models: string[];
	/** Human-readable reason when `ok` is false. */
	error?: string;
	status?: number;
}

/** Asks an endpoint for its model list (`GET {baseUrl}/models`); also serves as a connection test. */
export async function discoverModels(
	info: Pick<ProviderInfo, 'sdkAdapter' | 'baseUrl' | 'headers'>,
	apiKey?: string | null,
	timeoutMs = 8000,
): Promise<ModelDiscovery> {
	if (!info.baseUrl) return { ok: false, models: [], error: 'No base URL.' };
	const url = `${info.baseUrl.replace(/\/+$/, '')}/models`;
	const headers: Record<string, string> = { ...info.headers };
	if (apiKey) {
		if (info.sdkAdapter === 'anthropic') {
			headers['x-api-key'] = apiKey;
			headers['anthropic-version'] = '2023-06-01';
		} else {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}
	}
	try {
		// Never follow a redirect: it could forward the key to another host.
		const response = await fetch(url, {
			headers,
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.status === 401 || response.status === 403) {
			return { ok: false, models: [], status: response.status, error: `The endpoint rejected the API key (${response.status}).` };
		}
		if (!response.ok) {
			return {
				ok: false,
				models: [],
				status: response.status,
				error:
					response.status === 404
						? `No model list at ${url} (404). Check the base URL, which often needs to end in /v1.`
						: `The endpoint answered ${response.status} at ${url}.`,
			};
		}
		const parsed = ModelsResponseSchema.safeParse(await response.json());
		if (!parsed.success) {
			return { ok: false, models: [], status: response.status, error: `${url} did not return a model list.` };
		}
		return { ok: true, status: response.status, models: parsed.data.data.map((m) => m.id).filter((id) => id !== '') };
	} catch (err) {
		const timedOut = err instanceof Error && err.name === 'TimeoutError';
		return { ok: false, models: [], error: `${timedOut ? 'Timed out' : 'Could not connect'} (${url}).` };
	}
}
