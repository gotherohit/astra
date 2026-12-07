import { z } from 'zod';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { AstraTool, ToolContext } from './index.js';

const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_CHARS = 20_000;

/**
 * Checks whether an IPv4/IPv6 address belongs to loopback, link-local, or private ranges.
 * Used to block SSRF against local/internal services.
 */
export function isPrivateIp(ip: string): boolean {
	const normalized = ip.toLowerCase().replace(/^::ffff:/, '');
	const version = isIP(normalized);
	if (version === 4) {
		const parts = normalized.split('.').map(Number);
		const a = parts[0] ?? 0;
		const b = parts[1] ?? 0;
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 169 && b === 254) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
		return false;
	}
	if (version === 6) {
		if (normalized === '::1' || normalized === '::') return true;
		if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
		if (normalized.startsWith('fe80')) return true; // link-local
		return false;
	}
	return true; // Unknown format -> fail closed
}

export async function validatePublicUrl(rawUrl: string): Promise<URL> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid URL: "${rawUrl}"`);
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`Blocked protocol "${parsed.protocol}". Only http and https are allowed.`);
	}

	const host = parsed.hostname.toLowerCase();
	if (
		host === 'localhost' ||
		host.endsWith('.local') ||
		host.endsWith('.internal') ||
		host.endsWith('.localhost')
	) {
		throw new Error(`Blocked host "${host}": local/internal addresses are not allowed.`);
	}

	if (isIP(host) !== 0) {
		if (isPrivateIp(host)) {
			throw new Error(`Blocked private/loopback IP address "${host}".`);
		}
		return parsed;
	}

	const records = await lookup(host, { all: true });
	for (const rec of records) {
		if (isPrivateIp(rec.address)) {
			throw new Error(`Blocked "${host}": resolved to private IP ${rec.address}.`);
		}
	}

	return parsed;
}

export function htmlToText(html: string): string {
	return html
		.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
		.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
		.replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ')
		.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;/gi, ' ')
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/[ \t]+/g, ' ')
		.replace(/[ \t]*\n[ \t]*/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

const webFetchInputSchema = z.object({
	url: z.string().url().describe('Public http:// or https:// URL to fetch.'),
	maxChars: z
		.number()
		.int()
		.positive()
		.max(MAX_RESPONSE_CHARS)
		.optional()
		.describe(`Maximum characters to return (default ${MAX_RESPONSE_CHARS}).`),
});

type WebFetchInput = z.infer<typeof webFetchInputSchema>;

export const webFetchTool: AstraTool<WebFetchInput> = {
	name: 'web_fetch',
	description:
		'Fetch a public web page or document over HTTP/HTTPS and return clean readable text. ' +
		'Blocks local/private network addresses for security.',
	inputSchema: webFetchInputSchema,
	readOnly: true,
	parallelSafe: true,
	requiresPermission: true,
	describeCall: ({ url }) => url,

	run: async ({ url, maxChars }: WebFetchInput, ctx: ToolContext): Promise<string> => {
		let parsed: URL;
		try {
			parsed = await validatePublicUrl(url);
		} catch (err) {
			return `Error: ${err instanceof Error ? err.message : String(err)}`;
		}

		const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal;

		try {
			const response = await fetch(parsed.toString(), {
				signal,
				redirect: 'follow',
				headers: {
					'User-Agent': 'Astra-Agent/0.1 (+https://github.com/gotherohit/astra)',
					Accept: 'text/html, text/plain, application/json, text/markdown;q=0.9, */*;q=0.1',
				},
			});

			// Re-verify final redirected URL against SSRF rules
			if (response.url && response.url !== parsed.toString()) {
				await validatePublicUrl(response.url);
			}

			if (!response.ok) {
				return `Error: HTTP ${response.status} ${response.statusText} fetching ${parsed.toString()}`;
			}

			const contentType = response.headers.get('content-type') ?? '';
			const raw = await response.text();
			const text = contentType.includes('html') ? htmlToText(raw) : raw.trim();

			const limit = maxChars ?? MAX_RESPONSE_CHARS;
			const clipped =
				text.length > limit
					? `${text.slice(0, limit)}\n\n… [truncated from ${text.length} chars]`
					: text;

			return `URL: ${response.url || parsed.toString()}\nContent-Type: ${contentType || 'unknown'}\n\n${clipped}`;
		} catch (err) {
			const e = err as Error;
			if (e.name === 'AbortError' || e.name === 'TimeoutError') {
				return `Error: Fetch timed out or was cancelled for ${parsed.toString()}`;
			}
			return `Error fetching ${parsed.toString()}: ${e.message}`;
		}
	},
};
