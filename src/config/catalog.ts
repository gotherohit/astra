import { z } from 'zod';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import bundledCatalog from './models.bundled.json' with { type: 'json' };

/**
 * Model metadata (context window, output limit, price, reasoning support) from
 * models.dev, the open catalog other coding agents use too.
 *
 * Only *facts about models* are read from it. Endpoints and credentials never come
 * from this download, so a tampered catalog cannot redirect an API key.
 */
const ModelMetaSchema = z.object({
	name: z.string().optional(),
	context: z.number().positive().optional(),
	output: z.number().positive().optional(),
	/** USD per 1M tokens */
	in: z.number().nonnegative().optional(),
	out: z.number().nonnegative().optional(),
	cacheRead: z.number().nonnegative().optional(),
	cacheWrite: z.number().nonnegative().optional(),
	reasoning: z.boolean().optional(),
	efforts: z.array(z.string()).optional(),
	vision: z.boolean().optional(),
	released: z.string().optional(),
	/** Still priced and measured for people who use it, but no longer offered in the picker. */
	deprecated: z.boolean().optional(),
});
export type ModelMeta = z.infer<typeof ModelMetaSchema>;

const CatalogSchema = z.record(z.string(), z.record(z.string(), ModelMetaSchema));
export type ModelCatalog = z.infer<typeof CatalogSchema>;

const CATALOG_URL = 'https://models.dev/api.json';
const CACHE_FILE = join(homedir(), '.astra', 'models-cache.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Astra provider ID -> models.dev provider IDs */
const SOURCES: Record<string, string[]> = {
	openai: ['openai'],
	anthropic: ['anthropic'],
	google: ['google'],
	vertex: ['google-vertex', 'google-vertex-anthropic'],
	deepseek: ['deepseek'],
	minimax: ['minimax'],
	zai: ['zai'],
	xai: ['xai'],
	mistral: ['mistral'],
	groq: ['groq'],
	openrouter: ['openrouter'],
};

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
	return typeof value === 'object' && value !== null ? (value as Json) : {};
}

function asNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asPositive(value: unknown): number | undefined {
	return asNumber(value) || undefined;
}

/** Reduces the multi-MB upstream file to the providers and fields Astra uses. */
export function compactCatalog(raw: unknown): ModelCatalog {
	const out: ModelCatalog = {};
	for (const [pid, sources] of Object.entries(SOURCES)) {
		const models: Record<string, ModelMeta> = {};
		for (const source of sources) {
			const upstream = asObject(asObject(asObject(raw)[source]).models);
			for (const [id, value] of Object.entries(upstream)) {
				const m = asObject(value);
				const modalities = asObject(m.modalities);
				const outputs = Array.isArray(modalities.output) ? modalities.output : ['text'];
				// An agent needs tool calling and text output; skip embeddings, TTS, image models.
				if (m.tool_call !== true || !outputs.includes('text')) continue;
				const limit = asObject(m.limit);
				const cost = asObject(m.cost);
				const reasoningOptions = Array.isArray(m.reasoning_options) ? m.reasoning_options : [];
				const effort = reasoningOptions.map(asObject).find((o) => o.type === 'effort');
				const meta: ModelMeta = {
					name: typeof m.name === 'string' ? m.name : undefined,
					context: asPositive(limit.context),
					output: asPositive(limit.output),
					in: asNumber(cost.input),
					out: asNumber(cost.output),
					cacheRead: asNumber(cost.cache_read),
					cacheWrite: asNumber(cost.cache_write),
					reasoning: m.reasoning === true ? true : undefined,
					efforts: Array.isArray(effort?.values)
						? effort.values.filter((v): v is string => typeof v === 'string')
						: undefined,
					vision:
						Array.isArray(modalities.input) && modalities.input.includes('image') ? true : undefined,
					released: typeof m.release_date === 'string' ? m.release_date : undefined,
					deprecated: m.status === 'deprecated' ? true : undefined,
				};
				// Round-trip drops the undefined keys so the cache file stays small.
				models[id] = JSON.parse(JSON.stringify(meta)) as ModelMeta;
			}
		}
		if (Object.keys(models).length > 0) out[pid] = models;
	}
	return out;
}

const BUNDLED: ModelCatalog = CatalogSchema.parse(bundledCatalog);
let current: ModelCatalog | null = null;
let fetchedAt = 0;

function load(): ModelCatalog {
	if (current) return current;
	current = BUNDLED;
	try {
		const cached = asObject(JSON.parse(readFileSync(CACHE_FILE, 'utf-8')));
		const parsed = CatalogSchema.safeParse(cached.catalog);
		if (parsed.success) {
			current = { ...BUNDLED, ...parsed.data };
			fetchedAt = Date.parse(String(cached.fetchedAt)) || 0;
		}
	} catch {
		// No cache yet: the bundled snapshot is enough.
	}
	return current;
}

/**
 * Refreshes the catalog at most once a day. Best-effort: any failure keeps the
 * current data. Set ASTRA_DISABLE_CATALOG_FETCH=1 to stay offline.
 */
export async function refreshCatalog(options: { force?: boolean } = {}): Promise<boolean> {
	load();
	if (process.env.ASTRA_DISABLE_CATALOG_FETCH) return false;
	const age = Date.now() - fetchedAt;
	if (!options.force && age >= 0 && age < CACHE_TTL_MS) return false;
	try {
		const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(20_000) });
		if (!res.ok) return false;
		const next = compactCatalog(await res.json());
		if (Object.keys(next).length === 0) return false;
		current = { ...BUNDLED, ...next };
		fetchedAt = Date.now();
		mkdirSync(dirname(CACHE_FILE), { recursive: true });
		const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
		writeFileSync(
			tmp,
			JSON.stringify({ fetchedAt: new Date().toISOString(), catalog: next }),
			'utf-8',
		);
		renameSync(tmp, CACHE_FILE);
		return true;
	} catch {
		return false;
	}
}

export function getCatalogModels(providerId: string): Record<string, ModelMeta> {
	return load()[providerId] ?? {};
}

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`;
	return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);
}

/** One-line "1M context · $0.3/$1.2 per 1M" label shared by the CLI and Web pickers. */
export function describeModelMeta(meta: ModelMeta | undefined, isLocal = false): string {
	const parts: string[] = [];
	if (meta?.context) parts.push(`${formatTokens(meta.context)} context`);
	if (isLocal) {
		parts.push('local');
	} else if (meta?.in !== undefined && meta.out !== undefined) {
		parts.push(meta.in === 0 && meta.out === 0 ? 'free' : `$${meta.in}/$${meta.out} per 1M`);
	}
	return parts.join(' · ');
}
