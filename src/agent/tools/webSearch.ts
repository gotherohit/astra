import { z } from 'zod';
import type { AstraTool, ToolContext } from './index.js';

const SEARCH_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_RESULTS = 6;
const MAX_RESULTS_CAP = 10;

export interface WebSearchResultItem {
	title: string;
	url: string;
	snippet: string;
}

const webSearchInputSchema = z.object({
	query: z.string().min(1).describe('Search query keywords.'),
	maxResults: z
		.number()
		.int()
		.positive()
		.max(MAX_RESULTS_CAP)
		.optional()
		.describe(`Number of results to return (default ${DEFAULT_MAX_RESULTS}, max ${MAX_RESULTS_CAP}).`),
	domain: z
		.string()
		.optional()
		.describe('Optional domain filter, e.g. "developer.mozilla.org" or "github.com".'),
});

export type WebSearchInput = z.infer<typeof webSearchInputSchema>;

function decodeEntities(raw: string): string {
	return raw
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, num: string) => String.fromCharCode(parseInt(num, 10)))
		.replace(/<[^>]+>/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Unwraps DuckDuckGo redirect links (`//duckduckgo.com/l/?uddg=https%3A%2F%2F...`)
 * into the clean destination URL.
 */
export function unwrapDuckDuckGoUrl(rawHref: string): string {
	const cleaned = decodeEntities(rawHref).trim();
	const normalized = cleaned.startsWith('//') ? `https:${cleaned}` : cleaned;
	try {
		const parsed = new URL(normalized);
		const uddg = parsed.searchParams.get('uddg');
		if (uddg && (uddg.startsWith('http://') || uddg.startsWith('https://'))) {
			return uddg;
		}
		return normalized;
	} catch {
		return normalized;
	}
}

/**
 * Parses result blocks from DuckDuckGo's lightweight HTML endpoint.
 */
export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchResultItem[] {
	const results: WebSearchResultItem[] = [];
	// Match each result anchor with class="result__a" and optional following snippet
	const anchorRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
	let match: RegExpExecArray | null;

	while ((match = anchorRe.exec(html)) !== null && results.length < limit) {
		const rawHref = match[1] ?? '';
		const rawTitle = match[2] ?? '';
		const url = unwrapDuckDuckGoUrl(rawHref);
		if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
		const title = decodeEntities(rawTitle);
		if (!title) continue;

		// Look ahead a bounded slice for the snippet associated with this result
		const after = html.slice(match.index + match[0].length, match.index + match[0].length + 1800);
		const snipMatch =
			/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(after) ??
			/<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(after);
		const snippet = snipMatch ? decodeEntities(snipMatch[1] ?? '').slice(0, 260) : '';

		results.push({ title, url, snippet });
	}
	return results;
}

async function searchWithTavily(
	query: string,
	maxResults: number,
	apiKey: string,
	signal?: AbortSignal,
): Promise<WebSearchResultItem[]> {
	const res = await fetch('https://api.tavily.com/search', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			api_key: apiKey,
			query,
			max_results: maxResults,
			search_depth: 'basic',
		}),
		signal,
	});
	if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
	const data = (await res.json()) as {
		results?: Array<{ title?: string; url?: string; content?: string }>;
	};
	return (data.results ?? []).slice(0, maxResults).map((r) => ({
		title: (r.title ?? '').trim(),
		url: (r.url ?? '').trim(),
		snippet: (r.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 260),
	}));
}

async function searchWithBrave(
	query: string,
	maxResults: number,
	apiKey: string,
	signal?: AbortSignal,
): Promise<WebSearchResultItem[]> {
	const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
	const res = await fetch(url, {
		headers: {
			Accept: 'application/json',
			'X-Subscription-Token': apiKey,
		},
		signal,
	});
	if (!res.ok) throw new Error(`Brave Search HTTP ${res.status}`);
	const data = (await res.json()) as {
		web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
	};
	return (data.web?.results ?? []).slice(0, maxResults).map((r) => ({
		title: (r.title ?? '').trim(),
		url: (r.url ?? '').trim(),
		snippet: decodeEntities(r.description ?? '').slice(0, 260),
	}));
}

async function searchWithDuckDuckGo(
	query: string,
	maxResults: number,
	signal?: AbortSignal,
): Promise<WebSearchResultItem[]> {
	const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
	const res = await fetch(url, {
		headers: {
			'User-Agent':
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
			Accept: 'text/html,application/xhtml+xml',
			'Accept-Language': 'en-US,en;q=0.9',
		},
		signal,
	});
	if (!res.ok) {
		throw new Error(`DuckDuckGo HTTP ${res.status}`);
	}
	const html = await res.text();
	return parseDuckDuckGoHtml(html, maxResults);
}

export function formatSearchResults(
	query: string,
	provider: string,
	items: WebSearchResultItem[],
): string {
	if (items.length === 0) {
		return `No web search results found for "${query}" (${provider}).`;
	}
	const lines: string[] = [`Web search results for "${query}" (${provider}):`, ''];
	items.forEach((item, idx) => {
		lines.push(`${idx + 1}. ${item.title}`);
		lines.push(`   URL: ${item.url}`);
		if (item.snippet) {
			lines.push(`   ${item.snippet}`);
		}
	});
	lines.push('', 'Tip: Call `web_fetch` on any URL above to read the full page cleanly.');
	return lines.join('\n');
}

export const webSearchTool: AstraTool<WebSearchInput> = {
	name: 'web_search',
	description:
		'Fast, lightweight web search returning titles, URLs, and snippets without launching a browser. ' +
		'Use this first to research concepts, docs, or recent topics, then call `web_fetch` on specific URLs to read full pages. ' +
		'Only use `browser` when a page requires JavaScript interaction, forms, login, or visual inspection.',
	inputSchema: webSearchInputSchema,
	readOnly: true,
	parallelSafe: true,
	requiresPermission: true,
	describeCall: ({ query, domain }) => (domain ? `${query} (site:${domain})` : query),

	async run(input: WebSearchInput, ctx: ToolContext): Promise<string> {
		const maxResults = Math.min(input.maxResults ?? DEFAULT_MAX_RESULTS, MAX_RESULTS_CAP);
		const fullQuery = input.domain ? `site:${input.domain.trim()} ${input.query.trim()}` : input.query.trim();

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
		const onAbort = () => controller.abort();
		ctx.signal?.addEventListener('abort', onAbort, { once: true });

		try {
			const tavilyKey = process.env.TAVILY_API_KEY?.trim();
			if (tavilyKey) {
				const items = await searchWithTavily(fullQuery, maxResults, tavilyKey, controller.signal);
				return formatSearchResults(fullQuery, 'tavily', items);
			}

			const braveKey = process.env.BRAVE_API_KEY?.trim();
			if (braveKey) {
				const items = await searchWithBrave(fullQuery, maxResults, braveKey, controller.signal);
				return formatSearchResults(fullQuery, 'brave', items);
			}

			const items = await searchWithDuckDuckGo(fullQuery, maxResults, controller.signal);
			return formatSearchResults(fullQuery, 'duckduckgo', items);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return `Error: web_search failed: ${msg}`;
		} finally {
			clearTimeout(timer);
			ctx.signal?.removeEventListener('abort', onAbort);
		}
	},
};
